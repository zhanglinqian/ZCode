import { expect, it } from "vitest";
import config from "../electron-builder.config.js";

it("ships the full Codex tree and leaves native Codex resources inside Mac signing", () => {
  expect(config.extraResources).toEqual(
    expect.arrayContaining([expect.objectContaining({ to: "tools/codex", filter: ["**/*"] })]),
  );
  const ignored = (path: string) =>
    config.mac.signIgnore.some((pattern: string) => new RegExp(pattern).test(path));
  for (const relative of [
    "bin/codex",
    "bin/codex-code-mode-host",
    "codex-path/rg",
    "codex-resources/voice/lib/libffi.8.dylib",
  ]) {
    expect(ignored(`/tmp/Fen Jue.app/Contents/Resources/tools/codex/${relative}`)).toBe(false);
    expect(
      ignored(`C:\\build\\Contents\\Resources\\tools\\codex\\${relative.replaceAll("/", "\\")}`),
    ).toBe(false);
  }
  expect(ignored("/tmp/Fen Jue.app/Contents/Resources/tools/rg/rg")).toBe(true);
});

it("has no unbound identifiers in platform-specific packaging hooks", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { resolve, join } = await import("node:path");
  const root = resolve(import.meta.dirname, "../../..");
  const dir = await mkdtemp(join(tmpdir(), "fenjue-builder-lint-"));
  try {
    const configPath = join(dir, "config.json");
    await writeFile(
      configPath,
      JSON.stringify({ env: { node: true }, categories: {}, rules: { "no-undef": "error" } }),
    );
    execFileSync(
      process.execPath,
      [
        resolve(root, "node_modules/oxlint/bin/oxlint"),
        "--no-ignore",
        "-c",
        configPath,
        resolve(root, "packages/desktop/electron-builder.config.js"),
      ],
      { cwd: root, encoding: "utf8" },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("feeds the installer a fenjue-only flavor define for managed engine tools access", async () => {
  const { readFile } = await import("node:fs/promises");
  const { resolve } = await import("node:path");
  const { installerProductFlavorDefineLine } = await import("../electron-builder.config.js");
  expect(installerProductFlavorDefineLine("fenjue")).toBe(
    "!define ZCODE_INSTALLER_PRODUCT_FENJUE\n",
  );
  expect(installerProductFlavorDefineLine("production")).toBe("");
  const { installerProcessHelperDefineLine } = await import("../electron-builder.config.js");
  expect(installerProcessHelperDefineLine("C:\\build\\Fen Jue")).toContain(
    '"C:\\build\\Fen Jue\\resources\\tools\\runtime-host\\zcode-installer-process-helper.exe"',
  );
  const nsh = await readFile(resolve(import.meta.dirname, "../build/installer.nsh"), "utf8");
  expect(nsh).toContain("zcode-product-flavor-x64.nsh");
  expect(nsh).toContain("zcode-product-flavor-arm64.nsh");
  expect(nsh).toContain("!insertmacro ZCodeGrantManagedEngineToolsAccess");
  expect(nsh).toContain(
    `'"$SYSDIR\\icacls.exe" "$INSTDIR\\resources\\tools" /grant "$%USERDOMAIN%\\$%USERNAME%:(OI)(CI)M"'`,
  );
});
