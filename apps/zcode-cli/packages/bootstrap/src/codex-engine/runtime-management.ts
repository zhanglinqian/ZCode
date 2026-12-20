import type { CodexManagementParams, CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";
import { readCodexVersion } from "./runtime-info.js";
import { installCodexRuntime, rollbackCodexRuntime } from "./runtime-install.js";

export async function changeCodexRuntime(
  params: Extract<CodexManagementParams, { generation: number }>,
): Promise<CodexManagementResult> {
  const install = params.action === "install";
  const current = await readCodexVersion(install);
  if (current.kind !== "version") return current;
  if (current.generation !== params.generation) return { kind: "error", reason: "changed" };
  try {
    if (install) {
      if (current.release?.status !== "update" || current.release.version !== params.version)
        return { kind: "error", reason: "changed" };
      await installCodexRuntime(params.version, undefined, params.generation);
    } else {
      if (current.source !== "managed") return { kind: "error", reason: "changed" };
      await rollbackCodexRuntime(params.generation);
    }
  } catch {
    return { kind: "error", reason: install ? "installFailed" : "rollbackFailed" };
  }
  return readCodexVersion(false);
}
