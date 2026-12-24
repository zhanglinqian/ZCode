import {latestSource,readSource,type Source} from "./engine-source.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { compareSemverVersions } from "@zcode/shared";
import { z } from "zod";
import type { CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";
import { codexProcessEnv, resolveCodexRuntime } from "./runtime.js";

const versionSchema = z.string().regex(/^((?:0|[1-9]\d*)\.){2}(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|[\da-zA-Z-]*[a-zA-Z-][\da-zA-Z-]*)(?:\.(?:0|[1-9]\d*|[\da-zA-Z-]*[a-zA-Z-][\da-zA-Z-]*))*)?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/u);

// latest 只接受正式版，同一主次补丁号下预发布版低于正式版，构建元数据不参与比较。
export function compareStable(current: string, stable: string) {
  versionSchema.parse(current);
  versionSchema.parse(stable);
  if (stable.split("+")[0]!.includes("-")) throw new Error("Expected stable release");
  const order = compareSemverVersions(current, stable);
  if (order === null) throw new Error("Invalid version");
  return order < 0 ? "update" : order > 0 ? "ahead" : "current";
}

export async function readCodexVersion(check: boolean, source?: Source): Promise<CodexManagementResult> {
  let version: string;
  let generation: number | undefined;
  let managed = false;
  let installDirectory: string | undefined;
  try {
    const runtime = await resolveCodexRuntime();
    generation = runtime.generation;
    managed = runtime.managed === true;
    installDirectory = runtime.installDirectory;
    const shell = process.platform === "win32" && /\.(cmd|bat)$/iu.test(runtime.executable);
    const { stdout } = await promisify(execFile)(shell ? `"${runtime.executable}"` : runtime.executable, ["--version"], {
      shell, env: codexProcessEnv(runtime), timeout: 5000, windowsHide: true, maxBuffer: 4096,
    });
    version = versionSchema.parse(stdout.trim().replace(/^codex(?:-cli)?\s+/iu, ""));
  } catch {
    return { kind: "error", reason: "runtime" };
  }
  const info = {
    kind: "version", version, ...(generation === undefined ? {} : {generation}),
    source: managed
      ? "managed"
      : !process.env.ZCODE_CODEX_LICENSE_PATH?.trim() && process.env.ZCODE_CODEX_BIN?.trim()
        ? "override"
        : process.env.ZCODE_CODEX_BUNDLE_ROOT?.trim()
          ? "bundle"
          : "path",
    ...(installDirectory ? { installDirectory } : {}),
  } as const;
  if (!check) return info;
  try {
    // 完整包元数据包含所有平台的历史版本，实测约 23 MB。只读取 latest，避免下载完整历史。
    const result=await latestSource(source??await readSource(),"@openai/codex");
    if(result.mirrorOnly)return {kind:"error",reason:"registry"};
    const metadata = z.object({
      name: z.literal("@openai/codex"),
      version: versionSchema,
      time: z.record(z.string(), z.string()).optional(),
    }).parse(result.value);
    const latest = metadata.version;
    const date = metadata.time?.[latest];
    return { ...info, release: {
      version: latest, status: compareStable(version, latest), checkedAt: Date.now(),
      ...(date && Number.isFinite(Date.parse(date)) ? { publishedAt: date } : {}),
    } };
  } catch {
    return { kind: "error", reason: "registry" };
  }
}
