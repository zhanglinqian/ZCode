import { randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { RELEASE_PUBLISHER_AUTHORITY } from "./connectProxy.js";
import { verifyWindowsPrivateDirectoryAcl } from "./windowsAcl.js";

export const RELEASE_UPLOAD_LEASE_RENEW_INTERVAL_MS = 5_000;
export const RELEASE_UPLOAD_LEASE_TTL_MS = 15_000;
const WINDOWS_RENAME_RETRY_DELAYS_MS = [15, 30, 60, 120] as const;

export type ReleaseUploadLeaseEnd = "stopped" | "revoked" | "expired" | "descriptor-error";

export interface ReleaseUploadLeaseClock {
  now(): number;
  schedule(callback: () => void, delayMs: number): () => void;
}

export interface ReleaseUploadLeaseOptions {
  /** 调用方提供其他用户无法替换的绝对路径。Windows 下须预先创建，且 DACL 只含当前用户、SYSTEM、Administrators。 */
  privateDirectory: string;
  runId: string;
  peerDeviceId: string;
  expiresAt: number;
  clock?: ReleaseUploadLeaseClock;
  close(reason: ReleaseUploadLeaseEnd): void | Promise<void>;
}

export interface ReleaseUploadLease {
  readonly signal: AbortSignal;
  /** 仅交给同进程的 CONNECT adapter。控制 API 只返回 publish 的路径。 */
  getConnectCapability(): string;
  /** CONNECT admission 与当前 run 的状态查询共用此门禁。 */
  isCurrent(): boolean;
  publish(proxyEndpoint: string): Promise<string>;
  renew(runId: string): Promise<void>;
  stop(runId: string): Promise<void>;
  revoke(): Promise<void>;
}

interface LeaseDescriptor {
  runId: string;
  proxyEndpoint: string;
  peerDeviceId: string;
  publisherAuthority: string;
  capability: string;
  expiresAt: number;
  leaseEpoch: number;
  leaseDeadline: number;
}

function createSystemClock(): ReleaseUploadLeaseClock {
  let offset = Date.now() - performance.now();
  return {
    now() {
      const elapsed = performance.now();
      // 系统时间回拨也消耗原有租约预算，同时遵守 Unix 时间的绝对截止时间。
      offset = Math.max(offset, Date.now() - elapsed);
      return Math.floor(offset + elapsed);
    },
    schedule(callback, delayMs) {
      const timer = setTimeout(callback, delayMs);
      timer.unref();
      return () => clearTimeout(timer);
    },
  };
}

function hasFileErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function withWindowsSharingRetry(operation: () => Promise<void>): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await operation();
      return;
    } catch (error) {
      const delay = WINDOWS_RENAME_RETRY_DELAYS_MS[attempt];
      // Windows/WSL 的读取句柄可能暂时禁止另一个进程 rename 或 unlink。
      if (
        process.platform !== "win32" ||
        delay === undefined ||
        !["EBUSY", "EPERM", "EACCES"].some((code) => hasFileErrorCode(error, code))
      ) {
        throw error;
      }
      await sleep(delay);
    }
  }
}

async function unlinkIfPresent(path: string): Promise<void> {
  try {
    await withWindowsSharingRetry(() => unlink(path));
  } catch (error) {
    if (!hasFileErrorCode(error, "ENOENT")) throw error;
  }
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  if (process.platform !== "win32") {
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if (!hasFileErrorCode(error, "EEXIST")) throw error;
    }
  }
  const info = await lstat(directory);
  if (
    !info.isDirectory() ||
    (process.platform !== "win32" &&
      (info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700))
  ) {
    throw new Error("release-upload.privateDirectoryRequired");
  }
  // descriptor 内含 CONNECT capability；Windows 下目录继承的 ACL 可能开放给 Users/Everyone，
  // 每次 rename 落盘前都实测 DACL，而不是沿用创建时的结论（父目录 ACL 事后也可能被改）。
  await verifyWindowsPrivateDirectoryAcl(directory);
}

async function writeDescriptor(
  path: string,
  descriptor: LeaseDescriptor,
  assertActive: () => void,
): Promise<void> {
  const temporaryPath = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporaryPath, "wx", 0o600);
  try {
    try {
      if (process.platform !== "win32") await file.chmod(0o600);
      await file.writeFile(`${JSON.stringify(descriptor)}\n`, "utf8");
    } finally {
      await file.close();
    }
    await withWindowsSharingRetry(() => {
      assertActive();
      return rename(temporaryPath, path);
    });
  } catch (error) {
    await unlinkIfPresent(temporaryPath);
    throw error;
  }
}

export async function createReleaseUploadLease(
  options: ReleaseUploadLeaseOptions,
): Promise<ReleaseUploadLease> {
  const { runId, peerDeviceId, expiresAt, close } = options;
  if (!isAbsolute(options.privateDirectory)) throw new Error("release-upload.privateDirectoryRequired");
  const privateDirectory = resolve(options.privateDirectory);
  if (
    !runId ||
    runId.length > 128 ||
    /[^A-Za-z0-9._~-]/.test(runId) ||
    runId === "." ||
    runId === ".." ||
    !peerDeviceId.trim()
  ) {
    throw new Error("release-upload.invalidLeaseIdentity");
  }
  await verifyWindowsPrivateDirectoryAcl(privateDirectory);
  const clock = options.clock ?? createSystemClock();
  const startedAt = clock.now();
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= startedAt) {
    throw new Error("release-upload.invalidLeaseExpiry");
  }

  const controller = new AbortController();
  // 同一 run 的旧 owner 清理时，只能 unlink 自己这一代的文件。
  const descriptorPath = join(privateDirectory, `${runId}-${randomUUID()}.json`);
  let capability = randomBytes(32).toString("hex");
  let proxyEndpoint: string | undefined;
  let leaseEpoch = 0;
  let leaseDeadline = Math.min(startedAt + RELEASE_UPLOAD_LEASE_TTL_MS, expiresAt);
  let cancelExpiry: (() => void) | undefined;
  let pendingWrite: Promise<void> | undefined;
  let descriptorMayExist = false;
  let cleanup: Promise<void> | undefined;

  function terminate(reason: ReleaseUploadLeaseEnd): Promise<void> {
    if (cleanup) return cleanup;
    const write = pendingWrite;
    const closing = Promise.resolve().then(() => close(reason));
    const unlinking = Promise.resolve().then(async () => {
      // 等待已提交给文件系统的 rename，确保旧写入无法在 unlink 之后重建文件。
      await write?.catch(() => undefined);
      if (descriptorMayExist) await unlinkIfPresent(descriptorPath);
    });
    cleanup = Promise.allSettled([closing, unlinking]).then((results) => {
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
      }
    });
    void cleanup.catch(() => undefined);
    capability = "";
    controller.abort(new Error(`release-upload.lease.${reason}`));
    cancelExpiry?.();
    return cleanup;
  }

  function checkExpiry(): void {
    if (!controller.signal.aborted && clock.now() >= leaseDeadline) {
      void terminate("expired");
    }
  }

  function assertActive(): void {
    checkExpiry();
    controller.signal.throwIfAborted();
  }

  function scheduleExpiry(): void {
    cancelExpiry?.();
    cancelExpiry = clock.schedule(
      () => {
        checkExpiry();
        if (!controller.signal.aborted) scheduleExpiry();
      },
      Math.max(0, leaseDeadline - clock.now()),
    );
  }

  function checkRun(requestedRunId: string): void {
    if (requestedRunId !== runId) throw new Error("release-upload.leaseRunMismatch");
  }

  function persist(endpoint: string, nextDeadline: number): Promise<void> {
    const nextEpoch = leaseEpoch + 1;
    const operation = Promise.resolve().then(async () => {
      try {
        assertActive();
        await ensurePrivateDirectory(privateDirectory);
        assertActive();
        descriptorMayExist = true;
        await writeDescriptor(
          descriptorPath,
          {
            runId,
            proxyEndpoint: endpoint,
            peerDeviceId,
            publisherAuthority: RELEASE_PUBLISHER_AUTHORITY,
            capability,
            expiresAt,
            leaseEpoch: nextEpoch,
            leaseDeadline: nextDeadline,
          },
          assertActive,
        );
        assertActive();
        leaseDeadline = nextDeadline;
        leaseEpoch = nextEpoch;
        scheduleExpiry();
      } catch (error) {
        void terminate("descriptor-error");
        throw error;
      } finally {
        pendingWrite = undefined;
      }
    });
    pendingWrite = operation;
    return operation;
  }

  scheduleExpiry();
  return {
    signal: controller.signal,
    getConnectCapability() {
      assertActive();
      return capability;
    },
    isCurrent() {
      checkExpiry();
      return !controller.signal.aborted && leaseEpoch > 0;
    },
    async publish(endpoint) {
      assertActive();
      const port = Number(/^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(endpoint)?.[1]);
      if (!(port <= 65_535) || endpoint !== `http://127.0.0.1:${port}`) {
        throw new Error("release-upload.invalidProxyEndpoint");
      }
      if (proxyEndpoint !== undefined) throw new Error("release-upload.leaseAlreadyPublished");
      proxyEndpoint = endpoint;
      await persist(endpoint, leaseDeadline);
      assertActive();
      return descriptorPath;
    },
    async renew(requestedRunId) {
      checkRun(requestedRunId);
      assertActive();
      if (proxyEndpoint === undefined || leaseEpoch === 0) {
        throw new Error("release-upload.leaseNotPublished");
      }
      const nextDeadline = Math.min(clock.now() + RELEASE_UPLOAD_LEASE_TTL_MS, expiresAt);
      await (pendingWrite ?? persist(proxyEndpoint, Math.max(leaseDeadline, nextDeadline)));
      assertActive();
    },
    async stop(requestedRunId) {
      checkRun(requestedRunId);
      checkExpiry();
      await terminate("stopped");
    },
    revoke: () => terminate("revoked"),
  };
}
