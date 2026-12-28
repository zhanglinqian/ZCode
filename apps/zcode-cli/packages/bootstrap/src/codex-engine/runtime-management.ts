import { readDshCredentialInfo } from "./dsh-credentials.js";
import { probeCodexSource } from "./runtime-archive.js";
import { latestSource, readSource, saveSource } from "./engine-source.js";
import type { CodexManagementParams, CodexManagementResult } from "@zcode/shared/zcode-protocol-v4";
import { readCodexVersion } from "./runtime-info.js";
import { installCodexRuntime, rollbackCodexRuntime } from "./runtime-install.js";

import { createEngineManager } from "./engine-manager.js";
import { hasReceipt, readSelection, runtimeStore } from "./runtime-selection.js";

class RejectedChange extends Error {
  constructor(readonly result: CodexManagementResult) {
    super("Codex change rejected");
  }
}

const manager = createEngineManager<CodexManagementResult>({
  codex: {
    status: () => readCodexVersion(false),
    committed: (generation, key) => hasReceipt(runtimeStore(), generation, key),
    async apply(generation, key) {
      const install = key.startsWith("install:");
      const migration = key === "install:0.171.0-alpha.13.2";
      if (
        migration &&
        (!process.env.ZCODE_CODEX_LICENSE_PATH?.trim() ||
          !process.env.ZCODE_CODEX_BUNDLE_ROOT?.trim())
      )
        throw new RejectedChange({ kind: "error", reason: "changed" });
      const source = install ? await readSource() : undefined;
      // 仅空选择允许首装。已选目录损坏时不能按未安装处理。
      if (
        install &&
        source &&
        process.env.ZCODE_CODEX_LICENSE_PATH?.trim() &&
        !process.env.ZCODE_CODEX_BUNDLE_ROOT?.trim()
      ) {
        const before = await readSelection(runtimeStore());
        if (before.generation !== generation)
          throw new RejectedChange({ kind: "error", reason: "changed" });
        if (!before.current) {
          const version = key.slice("install:".length);
          const result = await latestSource(source, "@openai/codex").catch(() => undefined);
          if (!result || result.mirrorOnly)
            throw new RejectedChange({ kind: "error", reason: "registry" });
          const value = result.value;
          if (
            !value ||
            typeof value !== "object" ||
            !("name" in value) ||
            value.name !== "@openai/codex" ||
            !("version" in value) ||
            value.version !== version
          )
            throw new RejectedChange({ kind: "error", reason: "changed" });
          return installCodexRuntime(version, undefined, generation, key, source);
        }
      }
      const current = await readCodexVersion(install && !migration, source);
      if (current.kind !== "version") throw new RejectedChange(current);
      if (current.generation !== generation)
        throw new RejectedChange({ kind: "error", reason: "changed" });
      if (install) {
        const version = key.slice("install:".length);
        const migrate =
          current.source === "bundle" &&
          current.version === version &&
          !!process.env.ZCODE_CODEX_LICENSE_PATH?.trim();
        if (
          !migrate &&
          (current.release?.status !== "update" || current.release.version !== version)
        )
          throw new RejectedChange({ kind: "error", reason: "changed" });
        await installCodexRuntime(version, undefined, generation, key, source);
      } else {
        if (current.source !== "managed")
          throw new RejectedChange({ kind: "error", reason: "changed" });
        await rollbackCodexRuntime(generation, key);
      }
    },
  },
});

export async function changeCodexRuntime(
  params: Extract<CodexManagementParams, { generation: number }>,
): Promise<CodexManagementResult> {
  try {
    return await manager.change(
      "codex",
      params.generation,
      params.action === "install" ? "install:" + params.version : "rollback",
      runtimeStore(),
    );
  } catch (error) {
    if (error instanceof RejectedChange) return error.result;
    // 不同目标竞争同一代时，发布失败方应刷新选择，不能误报下载失败。
    const latest = await readSelection(runtimeStore()).catch(() => undefined);
    if (latest && latest.generation !== params.generation)
      return { kind: "error", reason: "changed" };
    return {
      kind: "error",
      reason: params.action === "install" ? "installFailed" : "rollbackFailed",
    };
  }
}

let localDsh: ReturnType<typeof import("./dsh-manager.js").desktopDsh> | undefined;

export async function manageEngineSettings(
  params: CodexManagementParams,
): Promise<CodexManagementResult> {
  try {
    if (params.action === "sourceProbe") {
      const { ok, stage } = await probeCodexSource(params.source, "0.179.0");
      if (
        stage === "network" ||
        stage === "package" ||
        stage === "signature" ||
        stage === "archive"
      )
        return { kind: "probe", ok, stage };
      return { kind: "error", reason: "registry" };
    }
    if (params.action === "sourceSave") {
      try {
        await saveSource(params.source, params.expected);
      } catch {
        return {
          kind: "error",
          reason: (await readSource()).generation !== params.expected ? "changed" : "registry",
        };
      }
    }
    const { generation: revision, ...source } = await readSource();
    localDsh ??= (await import("./dsh-manager.js")).desktopDsh();
    if (params.action === "dshInstall") {
      try {
        await localDsh.install(params.generation, params.version);
      } catch {
        return { kind: "error", reason: "installFailed" };
      }
    }
    const { current, previous, generation: selection } = await readSelection(runtimeStore());
    const managed =
      !!process.env.ZCODE_CODEX_LICENSE_PATH?.trim();
    const bundle = !!process.env.ZCODE_CODEX_BUNDLE_ROOT?.trim();
    const state = {
      kind: "settings",
      source,
      revision,
      installDirectory: runtimeStore(),
      dsh: {
        ...(await localDsh.status()),
        // 与 DSH 官方 credential seam 同源：只回报状态与是否有可清除的文件值。
        ...(await readDshCredentialInfo()),
      },
      selection,
      missing: managed && !bundle && !current,
      rollback: !!current && (!!previous || bundle),
      migration: managed && bundle && !current,
    } as const;
    if (params.action !== "candidate" && !state.missing) return state;
    try {
      const { value, mirrorOnly } = await latestSource(source, "@openai/codex");
      if (
        !value ||
        typeof value !== "object" ||
        !("name" in value) ||
        value.name !== "@openai/codex" ||
        !("version" in value) ||
        typeof value.version !== "string" ||
        !["0.178.0", "0.179.0", "0.180.0"].includes(value.version)
      )
        return params.action === "candidate" ? { kind: "error", reason: "registry" } : state;
      return { ...state, candidate: value.version, mirrorOnly };
    } catch {
      // Missing state should remain visible when registry lookup fails; the explicit check action still reports the error.
      if (params.action === "candidate") return { kind: "error", reason: "registry" };
      return state;
    }
  } catch {
    return { kind: "error", reason: "registry" };
  }
}
