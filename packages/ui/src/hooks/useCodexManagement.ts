import { useCallback, useEffect, useRef, useState } from "react";
import type { CodexManagementParams, CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";
import { logger } from "@/logger.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";

type Action = "version" | "check" | "catalog" | "refresh";
type Result = CodexManagementResult;
const channelName = "fenjue-codex-catalog-refresh";

// 窗口之间只发送失效信号。各自从本机 Host 重读，不跨窗口传播目录或身份。
const listeners = new Set<() => void>();
export function useCodexRefreshListener(desktop: boolean) {
  const { zcodeTaskService, broadcastService } = useBaseWorkspaceServices();
  useEffect(() => {
    if (!desktop) return;
    const receiver = broadcastService.onMessage(({ channel }) => {
      if (channel !== channelName) return;
      if (listeners.size) {
        for (const listener of listeners) listener();
      } else {
        void zcodeTaskService
          .manageCodex?.({ action: "refresh" })
          .catch(() => logger.warn("[codex] 刷新本机窗口目录失败"));
      }
    });
    return () => receiver.dispose();
  }, [desktop, zcodeTaskService, broadcastService]);
}

function useQuery(initial: "version" | "catalog") {
  const { zcodeTaskService, broadcastService } = useBaseWorkspaceServices();
  const generation = useRef({ ticket: 0 }).current;
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(true);
  const read = useCallback(
    async (action: Action, notify = false) => {
      const ticket = ++generation.ticket;
      setBusy(true);
      setError(undefined);
      try {
        const data = await zcodeTaskService.manageCodex?.({ action });
        if (ticket !== generation.ticket) return;
        if (!data || data.kind === "error") {
          if (action !== "check") setResult(undefined);
          setError(data?.reason ?? "unsupported");
          return;
        }
        setResult(data);
        if (notify) {
          await broadcastService.send({ channel: channelName, payload: null }).catch(() => {
            if (ticket === generation.ticket) setError("broadcast");
          });
        }
      } catch {
        if (ticket === generation.ticket) {
          if (action !== "check") setResult(undefined);
          setError("unavailable");
        }
      } finally {
        if (ticket === generation.ticket) setBusy(false);
      }
    },
    [zcodeTaskService, broadcastService, generation],
  );
  useEffect(() => {
    void read(initial);
    return () => {
      generation.ticket++;
    };
  }, [initial, read, generation]);
  return { result, error, busy, read };
}

export function useCodexManagement() {
  const version = useQuery("version");
  const catalog = useQuery("catalog");
  const { zcodeTaskService, broadcastService } = useBaseWorkspaceServices();
  const refresh = catalog.read;
  const readVersion = version.read;
  const [pending, setPending] = useState<"install" | "rollback">();
  const [failure, setFailure] = useState<string>();
  const change = async (params: Extract<CodexManagementParams, { generation: number }>) => {
    setPending(params.action);
    setFailure(undefined);
    try {
      const result = await zcodeTaskService.manageCodex?.(params);
      if (result?.kind !== "version") {
        setFailure(result?.kind === "error" ? result.reason : "unsupported");
        if (result?.kind === "error" && result.reason === "changed") await readVersion("version");
        return;
      }
      // 即使设置页已关闭也通知其他窗口，版本提交由 CLI 持有。
      await Promise.all([
        readVersion("version"),
        refresh("refresh"),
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
    const listener = () => {
      void readVersion("version");
      void refresh("refresh");
    };
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, [refresh, readVersion]);
  return { version, catalog, change, pending, failure };
}
