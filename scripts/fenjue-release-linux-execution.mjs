import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";

const platform = "linux-x64";
const runIdPattern = /^[a-f0-9-]{36}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const bootPath = "/proc/sys/kernel/random/boot_id";

export function linuxReleasePaths(version) {
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version ?? "")) {
    throw new Error("invalid Linux release version");
  }
  const base = join("build", "fenjue-releases", version, platform);
  const state = join(base, "state");
  return {
    base,
    state,
    stem: join(state, `${platform}-${version}`),
    release: join(base, "release"),
    execution: join(base, "execution"),
    source: join(dirname(base), "linux-build"),
  };
}

export async function readOptional(path) {
  try {
    return await readFile(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function bootId() {
  const id = (await readOptional(bootPath))?.toString().trim();
  return runIdPattern.test(id ?? "") ? id : null;
}

async function syncDirectory(path) {
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

export async function writeRecord(path, record) {
  const temp = `${path}.${randomUUID()}.tmp`;
  const file = await open(temp, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(record));
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temp, path);
  await syncDirectory(dirname(path));
}

export async function readLinuxReleaseAttempt(directory, version, attempt) {
  if (![1, 2].includes(attempt)) throw new Error("invalid Linux execution attempt");
  const dir = join(directory, String(attempt));
  // 先读 cleanup。若先读 phase，可能把旧的 uploading 与 sealing 之后的清理确认拼在一起。
  const cleanupData = await readOptional(join(dir, "cleanup.json"));
  const data = await readOptional(join(dir, "record.json"));
  if (!data) return null;
  const record = JSON.parse(data);
  if (
    record.version !== version ||
    record.attempt !== attempt ||
    !runIdPattern.test(record.runId) ||
    !/^[a-f0-9]{40}$/.test(record.head) ||
    !["stable", "preview"].includes(record.channel) ||
    !Number.isSafeInteger(record.deadline) ||
    !(record.bootId === null || runIdPattern.test(record.bootId)) ||
    !["preparing", "staging", "uploading", "sealing", "sealed"].includes(record.phase) ||
    (["uploading", "sealing", "sealed"].includes(record.phase) &&
      (!digestPattern.test(record.candidate?.id) ||
        !digestPattern.test(record.candidate?.signature)))
  )
    throw new Error("invalid Linux release execution record");
  const cleanup = cleanupData && JSON.parse(cleanupData);
  if (
    cleanup &&
    (cleanup.runId !== record.runId ||
      cleanup.attempt !== attempt ||
      typeof cleanup.sshEnded !== "boolean" ||
      !Number.isInteger(cleanup.exitCode) ||
      cleanup.exitCode < 0 ||
      cleanup.exitCode > 255)
  ) {
    throw new Error("invalid Linux release cleanup record");
  }
  return { record, cleanup: cleanup ?? null };
}

export async function linuxReleaseStatus(version, runId, attempt) {
  const { execution } = linuxReleasePaths(version);
  if (!runIdPattern.test(runId) || ![1, 2].includes(attempt))
    throw new Error("invalid execution query");
  const entry = await readLinuxReleaseAttempt(execution, version, attempt);
  if (!entry) return { state: "unknown" };
  if (entry.record.runId !== runId) return { state: "different-run" };
  // 启动 ID 变化才能证明 WSL 内核已换代。PID 查询和租约时钟都不足以证明旧写入进程已退出。
  const currentBoot = await bootId();
  const expired =
    currentBoot !== null && entry.record.bootId !== null && currentBoot !== entry.record.bootId;
  const state = entry.cleanup ? "cleaned" : expired ? "expired" : "running";
  return { state, ...entry };
}

export async function beginLinuxRelease({ runId, attempt, version, channel, head, deadline }) {
  const { base, execution } = linuxReleasePaths(version);
  if (
    !runIdPattern.test(runId) ||
    ![1, 2].includes(attempt) ||
    !["stable", "preview"].includes(channel)
  ) {
    throw new Error("invalid Linux release execution arguments");
  }
  const dir = join(execution, String(attempt));
  if (attempt === 1) {
    await mkdir(base, { recursive: true });
    await syncDirectory(dirname(base));
    await mkdir(execution, { mode: 0o700 });
    await syncDirectory(base);
  } else {
    const original = await linuxReleaseStatus(version, runId, 1);
    if (!canResumeLinuxRelease(original, { head, channel, deadline })) {
      throw new Error("original Linux execution did not authorize recovery");
    }
  }
  if (Date.now() >= deadline) throw new Error("Linux release deadline reached");
  // mkdir 仲裁同版本的所有主控以及同时到达的恢复请求。残缺的槽位保留，禁止拆锁重试。
  await mkdir(dir, { mode: 0o700 });
  await syncDirectory(execution);
  await writeRecord(join(dir, "record.json"), {
    runId,
    attempt,
    version,
    channel,
    head,
    deadline,
    bootId: await bootId(),
    phase: "preparing",
  });
  return async (exitCode, sshEnded) =>
    writeRecord(join(dir, "cleanup.json"), { runId, attempt, exitCode, sshEnded });
}

export function canResumeLinuxRelease(status, { head, channel, deadline }) {
  return (
    (status.state === "expired" ||
      (status.state === "cleaned" && status.cleanup.sshEnded && status.cleanup.exitCode === 129)) &&
    status.record.phase === "uploading" &&
    status.record.head === head &&
    status.record.channel === channel &&
    status.record.deadline === deadline &&
    Date.now() < deadline
  );
}
