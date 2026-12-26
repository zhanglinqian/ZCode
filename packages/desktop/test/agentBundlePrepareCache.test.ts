import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { canReuseAgentBundle, hashDirectoryTree } from "../scripts/agent-bundle-prepare-cache.mjs";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function reuseInput(overrides: Record<string, unknown> = {}) {
  const marker = {
    schema: 3,
    commit: "previous-commit",
    platformKey: "darwin-arm64",
    flavor: "fenjue",
    externalEngines: "",
    producerPackageHash: "producer-hash",
    buildEnvironmentHash: "env-hash",
    dependencyInputHash: "deps-hash",
    lockfileHash: "lock-hash",
    outputHash: "output-hash",
  };
  return {
    marker,
    commit: "current-commit",
    platformKey: "darwin-arm64",
    flavor: "fenjue",
    externalEngines: "",
    producerPackageHash: "producer-hash",
    buildEnvironmentHash: "env-hash",
    dependencyInputHash: "deps-hash",
    lockfileHash: "lock-hash",
    outputHash: "output-hash",
    clean: true,
    changedPaths: [],
    ...overrides,
  };
}

it("only reuses a clean matching target when staged output is unchanged", () => {
  expect(canReuseAgentBundle(reuseInput())).toBe(true);
  expect(canReuseAgentBundle(reuseInput({ clean: false }))).toBe(false);
  expect(canReuseAgentBundle(reuseInput({ platformKey: "linux-x64" }))).toBe(false);
  expect(canReuseAgentBundle(reuseInput({ outputHash: "changed-output" }))).toBe(false);
  expect(canReuseAgentBundle(reuseInput({ lockfileHash: "changed-lock" }))).toBe(false);
  expect(canReuseAgentBundle(reuseInput({ producerPackageHash: "changed-producer" }))).toBe(false);
  expect(canReuseAgentBundle(reuseInput({ buildEnvironmentHash: "changed-env" }))).toBe(false);
  expect(canReuseAgentBundle(reuseInput({ dependencyInputHash: "changed-deps" }))).toBe(false);
});

it("allows documentation and Android version-only changes, but invalidates source changes", () => {
  const previousPubspec =
    "name: fenjue\nversion: 0.1.25+30\ndependencies:\n  flutter: sdk: flutter\n";
  const currentPubspec =
    "name: fenjue\nversion: 0.1.26+31\ndependencies:\n  flutter: sdk: flutter\n";
  expect(
    canReuseAgentBundle(
      reuseInput({
        changedPaths: ["docs/desktop/release.md", "apps/fenjue-mobile/pubspec.yaml"],
        previousPubspec,
        currentPubspec,
      }),
    ),
  ).toBe(true);
  expect(
    canReuseAgentBundle(reuseInput({ changedPaths: ["apps/zcode-cli/packages/cli/src/index.ts"] })),
  ).toBe(false);
  // 根 package.json 的 version 会编进 zcode.cjs，不能跳过重建。
  expect(canReuseAgentBundle(reuseInput({ changedPaths: ["package.json"] }))).toBe(false);
});

it("hashes staged files and notices missing output directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "zcode-agent-bundle-cache-"));
  roots.push(root);
  const output = join(root, "glm");
  await mkdir(output, { recursive: true });
  const file = join(output, "zcode.cjs");
  await writeFile(file, "first");
  const firstHash = hashDirectoryTree(output);
  expect(firstHash).toMatch(/^[0-9a-f]{64}$/);
  await writeFile(file, "second");
  expect(hashDirectoryTree(output)).not.toBe(firstHash);
  expect(hashDirectoryTree(join(root, "missing"))).toBeNull();
});
