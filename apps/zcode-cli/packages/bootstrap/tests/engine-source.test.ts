import { it, expect, vi, afterEach } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readSource,
  saveSource,
  registries,
  withSource,
  sourceFetch,
  latestSource,
} from "../src/codex-engine/engine-source.js";
afterEach(() => {
  vi.unstubAllGlobals();
});
it("isolates settings and rejects stale changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "sources-"));
  expect(await readSource(root)).toEqual({ mode: "auto", generation: 0 });
  const result = await Promise.allSettled(
    ["official", "mirror"].map((mode) => saveSource({ mode }, 0, root)),
  );
  expect(result.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect((await readSource(root)).generation).toBe(1);
  await saveSource({ mode: "custom", url: "https://example.org/npm" }, 1, root);
  expect(registries(await readSource(root))).toEqual(["https://example.org/npm/"]);
});
it.each(["http://x", "https://a:b@x", "https://x/?a", "https://x/#a"])(
  "rejects %s",
  async (url) => {
    await expect(saveSource({ mode: "custom", url }, 0)).rejects.toThrow();
  },
);
it.each([404, 429, 503])("falls back only in auto for %i", async (status) => {
  const fetch = vi
    .fn()
    .mockImplementation(
      async (url: string) =>
        new Response(null, { status: url.includes("npmmirror") ? status : 200 }),
    );
  vi.stubGlobal("fetch", fetch);
  const run = (mode: "auto" | "mirror") => withSource({ mode }, (base) => sourceFetch(base, {}));
  expect((await run("auto")).status).toBe(200);
  await expect(run("mirror")).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(3);
});
it("rejects arbitrary redirects without fallback", async () => {
  const fetch = vi.fn(async () => Response.redirect("https://evil.example/"));
  vi.stubGlobal("fetch", fetch);
  await expect(withSource({ mode: "auto" }, (base) => sourceFetch(base, {}))).rejects.toThrow(
    /redirect/i,
  );
  expect(fetch).toHaveBeenCalledTimes(1);
});
it("uses official latest and marks mirror-only results", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ version: "2" }))
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(Response.json({ version: "1" })),
  );
  expect(await latestSource({ mode: "auto" }, "@openai/codex")).toMatchObject({
    mirrorOnly: false,
    value: { version: "2" },
  });
  expect(await latestSource({ mode: "auto" }, "@openai/codex")).toMatchObject({
    mirrorOnly: true,
    value: { version: "1" },
  });
});

it("rejects oversized latest metadata without switching sources", async () => {
  const fetch = vi.fn(async () => Response.json({ data: "x".repeat(1024 * 1024) }));
  vi.stubGlobal("fetch", fetch);
  await expect(latestSource({ mode: "auto" }, "@openai/codex")).rejects.toThrow(/too large/);
  expect(fetch).toHaveBeenCalledTimes(1);
});
it("does not retry a cancelled operation", async () => {
  const signal = AbortSignal.abort();
  const fetch = vi.fn().mockRejectedValue(signal.reason);
  vi.stubGlobal("fetch", fetch);
  await expect(
    withSource({ mode: "auto" }, (base) => sourceFetch(base, { signal })),
  ).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("按本机管理协议保存配置并拒绝旧代次", async () => {
  const { manageEngineSettings } = await import("../src/codex-engine/runtime-management.js");
  const root = await mkdtemp(join(tmpdir(), "settings-"));
  vi.stubEnv("ZCODE_DATA_BASE_DIR", root);
  try {
    expect(
      await manageEngineSettings({
        action: "sourceSave",
        expected: 0,
        source: { mode: "official" },
      }),
    ).toMatchObject({ kind: "settings", source: { mode: "official" }, revision: 1 });
    expect(
      await manageEngineSettings({ action: "sourceSave", expected: 0, source: { mode: "auto" } }),
    ).toEqual({ kind: "error", reason: "changed" });
  } finally {
    vi.unstubAllEnvs();
  }
});
