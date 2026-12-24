import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { codexManagementResultSchema } from "@zcode/shared/zcode-protocol-v4";

const originalEnv = new Map<string, string | undefined>();
const envKeys = [
  "ZCODE_DATA_BASE_DIR",
  "ZCODE_FENJUE_TOOLS_ROOT",
  "ZCODE_CODEX_LICENSE_PATH",
  "ZCODE_CODEX_BUNDLE_ROOT",
];
for (const key of envKeys) originalEnv.set(key, process.env[key]);

afterEach(() => {
  vi.unstubAllGlobals();
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function missingCodexSettings() {
  const root = await mkdtemp(join(tmpdir(), "codex-missing-candidate-"));
  process.env.ZCODE_DATA_BASE_DIR = root;
  process.env.ZCODE_FENJUE_TOOLS_ROOT = join(root, "tools");
  process.env.ZCODE_CODEX_LICENSE_PATH = "test-license";
  process.env.ZCODE_CODEX_BUNDLE_ROOT = "";
  vi.resetModules();
  const { manageEngineSettings } = await import("../src/codex-engine/runtime-management.js");
  return codexManagementResultSchema.parse(await manageEngineSettings({ action: "settings" }));
}

it("missing Codex settings includes the candidate without a separate check action", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ name: "@openai/codex", version: "0.179.0" })),
  );
  const result = await missingCodexSettings();
  expect(result).toMatchObject({ kind: "settings", missing: true, candidate: "0.179.0" });
});

it("registry failure leaves missing settings visible for an explicit retry", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Promise.reject(new TypeError("offline"))),
  );
  const result = await missingCodexSettings();
  expect(result).toMatchObject({ kind: "settings", missing: true });
  if (result.kind === "settings") expect(result.candidate).toBeUndefined();
});
