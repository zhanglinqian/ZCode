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
