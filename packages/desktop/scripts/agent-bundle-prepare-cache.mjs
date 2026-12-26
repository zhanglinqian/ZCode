import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { join, relative, resolve } from "node:path";

export function onlyPubspecVersionChanged(previousText, currentText) {
  const versionPattern = /^version:\s*[^\r\n]+$/m;
  const previousMatch = versionPattern.exec(previousText);
  const currentMatch = versionPattern.exec(currentText);
  return Boolean(
    previousMatch &&
    currentMatch &&
    previousText.replace(versionPattern, "version: <version>") ===
      currentText.replace(versionPattern, "version: <version>"),
  );
}

export function hashDirectoryTree(rootPath) {
  const root = resolve(rootPath);
  const rootStat = lstatSync(root, { throwIfNoEntry: false });
  if (!rootStat?.isDirectory()) return null;

  const hash = createHash("sha256");
  const visit = (directoryPath) => {
    const entries = readdirSync(directoryPath, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
    for (const entry of entries) {
      const entryPath = join(directoryPath, entry.name);
      const entryStat = lstatSync(entryPath);
      const entryRelative = relative(root, entryPath).split("\\").join("/");
      hash.update(JSON.stringify([entryRelative, entryStat.size]));
      hash.update(String(entryStat.mode & 0o777));
      if (entryStat.isDirectory()) {
        hash.update("directory");
        visit(entryPath);
      } else if (entryStat.isSymbolicLink()) {
        hash.update("symlink");
        hash.update(readlinkSync(entryPath));
      } else if (entryStat.isFile()) {
        hash.update("file");
        hash.update(readFileSync(entryPath));
      } else {
        throw new Error(`无法校验文件类型 ${entryRelative}`);
      }
    }
  };
  visit(root);
  return hash.digest("hex");
}

function isDocumentationPath(path) {
  return path.startsWith("docs/") || path.startsWith("documents/") || path === "AGENTS.md";
}

export function canReuseAgentBundle({
  marker,
  commit,
  platformKey,
  flavor,
  externalEngines,
  producerPackageHash,
  buildEnvironmentHash,
  dependencyInputHash,
  lockfileHash,
  outputHash,
  clean,
  changedPaths,
  previousPubspec,
  currentPubspec,
}) {
  if (
    !marker ||
    !producerPackageHash ||
    !lockfileHash ||
    !buildEnvironmentHash ||
    !outputHash ||
    marker.schema !== 3 ||
    !clean ||
    marker.commit === "" ||
    marker.commit === undefined ||
    marker.platformKey !== platformKey ||
    marker.flavor !== flavor ||
    marker.externalEngines !== externalEngines ||
    marker.producerPackageHash !== producerPackageHash ||
    marker.buildEnvironmentHash !== buildEnvironmentHash ||
    marker.dependencyInputHash !== dependencyInputHash ||
    marker.lockfileHash !== lockfileHash ||
    marker.outputHash !== outputHash ||
    typeof commit !== "string" ||
    commit.length === 0
  ) {
    return false;
  }

  for (const path of changedPaths) {
    if (isDocumentationPath(path)) continue;
    if (
      path === "apps/fenjue-mobile/pubspec.yaml" &&
      previousPubspec !== undefined &&
      onlyPubspecVersionChanged(previousPubspec, currentPubspec ?? "")
    ) {
      continue;
    }
    return false;
  }
  return true;
}
