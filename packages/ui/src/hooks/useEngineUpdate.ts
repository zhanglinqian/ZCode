import { useCallback, useEffect, useRef, useState } from "react";
import type { CodexManagementParams, CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";

export type EngineUpdateEngine = "codex" | "dsh" | "workbuddy" | "minimax";
export type EngineUpdateState = Extract<CodexManagementResult, { kind: "engineUpdate" }>;
type Request = (params: CodexManagementParams) => Promise<CodexManagementResult | undefined>;

/**
 * 外部执行引擎官方版本只读检查：进入已安装引擎面板时自动检查一次，也可手动重试。
 * 结果仅为面板展示态，不下载、不安装；更新由用户点击后走各引擎既有安装动作。
 */
export function useEngineUpdate(request: Request, engine: EngineUpdateEngine, enabled: boolean) {
  const [result, setResult] = useState<EngineUpdateState>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const ticket = useRef(0);
  const checked = useRef(false);
  const check = useCallback(
    async (showError = true) => {
      const id = ++ticket.current;
      setBusy(true);
      setError(undefined);
      try {
        const data = await request({ action: "engineUpdateCheck", engine });
        if (id !== ticket.current) return;
        if (data?.kind === "engineUpdate" && data.engine === engine) {
          setResult(data);
          return;
        }
        setResult(undefined);
        if (showError) setError(data?.kind === "error" ? data.reason : "unsupported");
      } catch {
        if (id === ticket.current) {
          setResult(undefined);
          if (showError) setError("unavailable");
        }
      } finally {
        if (id === ticket.current) setBusy(false);
      }
    },
    [request, engine],
  );
  useEffect(() => {
    if (!enabled || checked.current) return;
    checked.current = true;
    // 进入面板的自动检查静默失败，不把离线提示伪装成引擎异常；手动重试才显示错误。
    void check(false);
  }, [enabled, check]);
  useEffect(
    () => () => {
      ticket.current++;
    },
    [],
  );
  return { result, busy, error, check };
}
