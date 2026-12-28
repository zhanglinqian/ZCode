import { isProxyMethodNotFoundError } from "@zcode/rpc";
import { parsePairedDeviceServerTarget } from "@zcode/shared/paired-devices";
import { codexManagementResultSchema } from "@zcode/shared/zcode-protocol-v4";
import { remoteAgentServiceGeneration } from "@/lib/remoteAgentServiceGeneration.js";
import {
  useRemoteWorkspaceSessionStore,
  type RemoteWorkspaceSession,
} from "@/store/remoteWorkspaceSessionStore.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CodexManagementParams, CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";
import { usePlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";

type Action =
  | "version"
  | "check"
  | "catalog"
  | "refresh"
  | "account"
  | "resetCatalog"
  | "quota"
  | "dshQuota";
type Result = CodexManagementResult;
type SnapshotAction = Action | "settings";
const channelName = "fenjue-codex-catalog-refresh";

// 上次成功结果仅作渲染进程首屏投影，按目标身份隔离；Host/CLI 仍是唯一真值，
// 每次挂载都会后台重读并覆盖该快照。
const snapshots = new Map<string, Result>();
function snapshotKey(target: string, action: SnapshotAction) {
  return `${target}:${action}`;
}
export function readCodexManagementSnapshot<T extends Result>(
  target: string,
  action: SnapshotAction,
): T | undefined {
  return snapshots.get(snapshotKey(target, action)) as T | undefined;
}
export function writeCodexManagementSnapshot(
  target: string,
  action: SnapshotAction,
  result?: Result,
): void {
  if (result) snapshots.set(snapshotKey(target, action), result);
  else snapshots.delete(snapshotKey(target, action));
}

// 窗口之间只发送失效信号。各自从本机 Host 重读，不跨窗口传播目录或身份。
const listeners = new Set<(reset: boolean) => void>();
export function useCodexRefreshListener(desktop: boolean) {
  const { zcodeTaskService, broadcastService } = useBaseWorkspaceServices();
  useEffect(() => {
    if (!desktop) return;
    const receiver = broadcastService.onMessage(({ channel, payload }) => {
      if (channel !== channelName) return;
      if (listeners.size) {
        for (const listener of listeners) listener(payload === "account");
      } else {
        void zcodeTaskService
          .manageCodex?.({ action: payload === "account" ? "resetCatalog" : "refresh" })
          .catch(() => logger.warn("[codex] 刷新本机窗口目录失败"));
      }
    });
    return () => receiver.dispose();
  }, [desktop, zcodeTaskService, broadcastService]);
}

export interface CodexPeer {
  deviceId: string;
  label: string;
  key: string;
  session: RemoteWorkspaceSession;
}

export function useCodexTargets() {
  const sessions = useRemoteWorkspaceSessionStore((state) => state.sessionsById);
  return useMemo(() => {
    const peers = new Map<string, CodexPeer>();
    for (const session of Object.values(sessions)) {
      const { target } = session;
      if (target?.kind !== "server") continue;
      const id = parsePairedDeviceServerTarget(target)?.deviceId;
      if (!id || peers.has(id)) continue;
      peers.set(id, {
        deviceId: id,
        label: target.name?.trim() ? target.name.trim() + " · " + id.slice(-8) : id,
        key: id + ":" + remoteAgentServiceGeneration(session.services.zcodeAgentService),
        session,
      });
    }
    return peers;
  }, [sessions]);
}

type Request = (params: CodexManagementParams) => Promise<Result | undefined>;

function useQuery(
  initial: "version" | "catalog" | "account" | "quota" | "dshQuota",
  request: Request,
  remote: boolean,
  enabled = true,
  targetKey = "local",
) {
  const { broadcastService } = useBaseWorkspaceServices();
  const generation = useRef({ ticket: 0 }).current;
  const cached = readCodexManagementSnapshot(targetKey, initial);
  const [result, setResult] = useState<Result | undefined>(cached);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(
    enabled && !(remote && initial === "account") && !cached,
  );
  const read = useCallback(
    async (action: Action, notify = false) => {
      const ticket = ++generation.ticket;
      setBusy(true);
      setError(undefined);
      try {
        const data = await request({ action });
        if (ticket !== generation.ticket) return;
        if (!data || data.kind === "error") {
          if (action !== "check") {
            setResult(undefined);
            writeCodexManagementSnapshot(targetKey, initial, undefined);
          }
          setError(data?.reason ?? "unsupported");
          return;
        }
        setResult(data);
        writeCodexManagementSnapshot(targetKey, initial, data);
        if (notify && !remote) {
          await broadcastService.send({ channel: channelName, payload: null }).catch(() => {
            if (ticket === generation.ticket) setError("broadcast");
          });
        }
      } catch {
        if (ticket === generation.ticket) {
          if (action !== "check") {
            setResult(undefined);
            writeCodexManagementSnapshot(targetKey, initial, undefined);
          }
          setError("unavailable");
        }
      } finally {
        if (ticket === generation.ticket) setBusy(false);
      }
    },
    [request, remote, broadcastService, generation, targetKey, initial],
  );
  useEffect(() => {
    if (!enabled || (remote && initial === "account")) return;
    void read(initial);
    return () => {
      generation.ticket++;
    };
  }, [initial, read, generation, remote, enabled]);
  return { result, error, busy, read };
}

export function useCodexManagement(peer?: CodexPeer) {
  const { zcodeTaskService, broadcastService } = useBaseWorkspaceServices();
  const session = peer?.session;
  const deviceId = peer?.deviceId;
  const remote = !!peer;
  const request = useCallback<Request>(
    async (params) => {
      if (!session) return zcodeTaskService.manageCodex?.(params);
      if (
        !deviceId ||
        useRemoteWorkspaceSessionStore.getState().sessionsById[session.sessionId] !== session
      )
        throw new Error("Disconnected Codex target");
      try {
        const result = await session.services.zcodeTaskService.managePairedCodex?.(
          deviceId,
          params,
        );
        return result && codexManagementResultSchema.parse(result);
      } catch (error) {
        if (isProxyMethodNotFoundError(error, "managePairedCodex")) return undefined;
        throw error;
      }
    },
    [session, deviceId, zcodeTaskService],
  );
  const account = useQuery("account", request, remote, true, peer?.key ?? "local");
  const readAccount = account.read;
  const version = useQuery("version", request, remote, true, peer?.key ?? "local");
  const catalog = useQuery("catalog", request, remote, true, peer?.key ?? "local");
  const quota = useQuery("quota", request, remote, false, peer?.key ?? "local");
  const dshQuota = useQuery("dshQuota", request, remote, false, peer?.key ?? "local");
  const refresh = catalog.read;
  const readVersion = version.read;
  const [pending, setPending] = useState<"install" | "rollback">();
  const [failure, setFailure] = useState<string>();
  const change = async (
    params: Extract<CodexManagementParams, { action: "install" | "rollback" }>,
  ) => {
    setPending(params.action);
    setFailure(undefined);
    try {
      const result = await request(params);
      if (result?.kind !== "version") {
        setFailure(result?.kind === "error" ? result.reason : "unsupported");
        if (result?.kind === "error" && result.reason === "changed") await readVersion("version");
        return;
      }
      // 即使设置页已关闭也通知其他窗口，版本提交由 CLI 持有。
      await Promise.all([
        readVersion("version"),
        refresh("refresh"),
        !remote &&
          broadcastService
            .send({ channel: channelName, payload: null })
            .catch(() => setFailure("broadcast")),
      ]);
    } catch {
      setFailure("unavailable");
      await readVersion("version");
    } finally {
      setPending(undefined);
    }
  };
  useEffect(() => {
    if (remote) return;
    const listener = (reset: boolean) => {
      void readAccount("account");
      void readVersion("version");
      void refresh(reset ? "resetCatalog" : "refresh");
    };
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, [refresh, readVersion, readAccount, remote]);
  const platform = usePlatform();
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const flow = useRef<{ cancel: boolean } | null>(null);
  useEffect(
    () => () => {
      if (flow.current) flow.current.cancel = true;
    },
    [],
  );
  const authenticate = async (action: "login" | "logout") => {
    if (remote || flow.current) return;
    const operation = { cancel: false };
    flow.current = operation;
    setAuthError(false);
    setAuthBusy(true);
    let loginId: string | undefined;
    const send = (params: CodexManagementParams) => zcodeTaskService.manageCodex?.(params);
    try {
      let result = await send({ action });
      if (result?.kind === "login") {
        loginId = result.loginId;
        if (!operation.cancel) {
          platform.openExternal(result.url);
          setWaiting(true);
        }
        do {
          if (!operation.cancel) await new Promise((resolve) => setTimeout(resolve, 1000));
          result = await send({
            action: operation.cancel ? "cancelLogin" : "loginStatus",
            loginId,
          });
        } while (result?.kind === "waiting");
      }
      if (result?.kind !== "account" && result?.kind !== "canceled") throw new Error();
      loginId = undefined;
    } catch {
      setAuthError(true);
      if (loginId) await send({ action: "cancelLogin", loginId })?.catch(() => {});
    } finally {
      setWaiting(false);
      await Promise.all([
        readAccount("account"),
        !remote && quota.read("quota"),
        refresh("resetCatalog"),
        broadcastService
          .send({ channel: channelName, payload: "account" })
          .catch(() => setFailure("broadcast")),
      ]);
      flow.current = null;
      setAuthBusy(false);
    }
  };
  const cancel = () => {
    if (flow.current) flow.current.cancel = true;
  };
  return {
    request,
    version,
    catalog,
    quota,
    dshQuota,
    change,
    pending,
    failure,
    account,
    authenticate,
    authBusy,
    authError,
    waiting,
    cancel,
  };
}
