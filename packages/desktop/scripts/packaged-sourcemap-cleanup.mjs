import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { extname, resolve } from "node:path";
import asar from "@electron/asar";

const SOURCEMAP_REFERENCE_EXTENSIONS = new Set([".js", ".cjs", ".mjs", ".css"]);
// 只清理位于行首的 sourceMappingURL 注释。压缩后的 bundle 可能在模板字符串里内嵌
// 这段文本（例如内嵌 TypeScript 编译器的 emitter 源码），行中匹配会把该行剩余内容整段
// 吞掉，直接产出语法损坏的产物；真实的 sourcemap 注释总是由构建工具单独成行输出。
const SOURCE_MAPPING_URL_LINE_RE = /(?:^|\r?\n)[ \t]*\/\/[#@][ \t]*sourceMappingURL=[^\r\n]*/g;
const SOURCE_MAPPING_URL_BLOCK_RE =
  /(?:^|\r?\n)[ \t]*\/\*[#@][ \t]*sourceMappingURL=[\s\S]*?\*\/[ \t]*/g;

/** electron-builder/asar 的 integrity 分块口径：4MB SHA256 分块 + 全文件哈希。 */
const INTEGRITY_BLOCK_SIZE = 4 * 1024 * 1024;

/** Chromium Pickle 的负载按 4 字节对齐。 */
const PICKLE_ALIGNMENT = 4;

export function stripSourceMappingUrlComments(source) {
  return source.replace(SOURCE_MAPPING_URL_LINE_RE, "").replace(SOURCE_MAPPING_URL_BLOCK_RE, "");
}

function walkFiles(rootDir, visitor) {
  if (!existsSync(rootDir)) {
    return;
  }

  for (const entry of readdirSync(rootDir)) {
    const entryPath = resolve(rootDir, entry);
    const stat = statSync(entryPath);
    if (stat.isDirectory()) {
      walkFiles(entryPath, visitor);
      continue;
    }
    if (stat.isFile()) {
      visitor(entryPath);
    }
  }
}

export function stripSourceMappingUrlCommentsInDirectory(rootDir) {
  const summary = { filesChanged: 0, referencesRemoved: 0 };
  walkFiles(rootDir, (filePath) => {
    if (!SOURCEMAP_REFERENCE_EXTENSIONS.has(extname(filePath))) {
      return;
    }
    const source = readFileSync(filePath, "utf8");
    const lineReferenceCount = source.match(SOURCE_MAPPING_URL_LINE_RE)?.length ?? 0;
    const blockReferenceCount = source.match(SOURCE_MAPPING_URL_BLOCK_RE)?.length ?? 0;
    const referencesRemoved = lineReferenceCount + blockReferenceCount;
    if (referencesRemoved === 0) {
      return;
    }

    writeFileSync(filePath, stripSourceMappingUrlComments(source));
    summary.filesChanged += 1;
    summary.referencesRemoved += referencesRemoved;
  });
  return summary;
}

export function removeSourceMapFilesInDirectory(rootDir) {
  const summary = { filesRemoved: 0 };
  walkFiles(rootDir, (filePath) => {
    if (extname(filePath) !== ".map") {
      return;
    }

    unlinkSync(filePath);
    summary.filesRemoved += 1;
  });
  return summary;
}

/** 与 @electron/asar 的 integrity 口径一致：全文件 SHA256 + 4MB 分块哈希。 */
function computeIntegrity(buffer) {
  const fileHash = createHash("sha256");
  const blocks = [];
  for (let start = 0; start < buffer.length; start += INTEGRITY_BLOCK_SIZE) {
    const block = buffer.subarray(start, Math.min(start + INTEGRITY_BLOCK_SIZE, buffer.length));
    fileHash.update(block);
    blocks.push(createHash("sha256").update(block).digest("hex"));
  }
  return {
    algorithm: "SHA256",
    hash: fileHash.digest("hex"),
    blockSize: INTEGRITY_BLOCK_SIZE,
    blocks,
  };
}

/**
 * Chromium Pickle 序列化 header：[4B payloadSize][4B strLen][json bytes][pad to 4]。
 * 与 @electron/asar lib/disk.js 的 createFilesystemWriteStream 逐字节同构。
 */
function serializeHeader(headerJsonBuffer) {
  const strPadding = (PICKLE_ALIGNMENT - (headerJsonBuffer.length % PICKLE_ALIGNMENT)) % PICKLE_ALIGNMENT;
  const headerPayload = Buffer.alloc(4 + headerJsonBuffer.length + strPadding);
  headerPayload.writeUInt32LE(headerJsonBuffer.length, 0);
  headerJsonBuffer.copy(headerPayload, 4);
  const headerBuf = Buffer.alloc(4 + headerPayload.length);
  headerBuf.writeUInt32LE(headerPayload.length, 0);
  headerPayload.copy(headerBuf, 4);
  return headerBuf;
}

/**
 * 内存定向重写 app.asar：不解包成数万小文件，直接在原归档 Buffer 上定位并改写。
 *
 * 背景：`files` 的 map 裁剪规则（`PACKAGING_PRUNE_PATTERNS` 里的排除 `*.map` 模式）已在
 * 打包层排除 sourcemap 文件，asar 里本无 `.map`；
 * 解包重打的唯一实际工作是剥离少数第三方依赖 JS 里残留的 sourceMappingURL 注释
 * （ROG-9 实测解包单步 162s）。内存路径把它压成一次顺序读 + 一次顺序写。
 *
 * 序列化按 asar 归档格式手工拼装（[8B size pickle][headerBuf][content]）：
 * header 树原序遍历，被剥离文件重算 integrity，`.map` 节点直接剔除，未变文件
 * 复用原 integrity 与内容切片（零拷贝）。offset 全量重算，产物与 fresh pack 自洽。
 */
function rewriteAsarInMemory({ appAsarPath, logger }) {
  const { header, headerSize } = asar.getRawHeader(appAsarPath);
  // asar 布局：[8B size pickle][headerBuf(headerSize)][content]，offset 相对 content 起点。
  const contentStart = 8 + headerSize;
  const raw = readFileSync(appAsarPath);
  const unpackedRoot = `${appAsarPath}.unpacked`;

  let referencesRemoved = 0;
  let filesChanged = 0;
  let mapsRemoved = 0;
  const contentChunks = [];
  let contentOffset = 0n;

  const walk = (files) => {
    for (const [name, node] of Object.entries(files)) {
      if (node.files) {
        walk(node.files);
        continue;
      }
      if (node.link || node.unpacked) {
        // symlink 与 unpacked 文件的内容不在归档内，节点原样保留即可。
        continue;
      }
      if (name.endsWith(".map")) {
        mapsRemoved += 1;
        delete files[name];
        continue;
      }

      const size = node.size ?? 0;
      const originalOffset = node.offset === undefined ? 0 : Number(node.offset);
      const slice = raw.subarray(contentStart + originalOffset, contentStart + originalOffset + size);
      const isStrippable = SOURCEMAP_REFERENCE_EXTENSIONS.has(extname(name));
      if (isStrippable) {
        const source = slice.toString("utf8");
        const lineReferenceCount = source.match(SOURCE_MAPPING_URL_LINE_RE)?.length ?? 0;
        const blockReferenceCount = source.match(SOURCE_MAPPING_URL_BLOCK_RE)?.length ?? 0;
        const hitCount = lineReferenceCount + blockReferenceCount;
        if (hitCount > 0) {
          const stripped = Buffer.from(stripSourceMappingUrlComments(source), "utf8");
          referencesRemoved += hitCount;
          filesChanged += 1;
          node.integrity = computeIntegrity(stripped);
          node.offset = contentOffset.toString();
          node.size = stripped.length;
          contentChunks.push(stripped);
          contentOffset += BigInt(stripped.length);
          continue;
        }
      }

      // 未变文件：integrity 复用原值（内容未变），offset 重定位到新内容区位置。
      node.offset = contentOffset.toString();
      contentChunks.push(slice);
      contentOffset += BigInt(size);
    }
  };

  walk(header.files);

  if (referencesRemoved === 0 && mapsRemoved === 0) {
    logger.log("[afterPack] app.asar sourcemap cleanup found no references");
    return { referencesRemoved, filesChanged, mapsRemoved, changed: false };
  }

  logger.log(
    `[afterPack] in-memory asar rewrite: stripping sourceMappingURL references=${referencesRemoved} files=${filesChanged} maps=${mapsRemoved}`,
  );
  const headerBuf = serializeHeader(Buffer.from(JSON.stringify(header), "utf8"));
  const rewrittenPath = `${appAsarPath}.rewriting`;
  rmSync(rewrittenPath, { force: true });
  try {
    // 分块顺序写：size pickle + header + content（chunks 与 header 里的 offset 顺序一致），
    // 避免对数百 MB 内容做一次整体内存拷贝。
    const fd = openSync(rewrittenPath, "w");
    try {
      // size pickle：[4B payloadSize=4][4B headerBuf.length]，与 createFilesystemWriteStream 同构。
      const sizeBuf = Buffer.alloc(8);
      sizeBuf.writeUInt32LE(4, 0);
      sizeBuf.writeUInt32LE(headerBuf.length, 4);
      writeSync(fd, sizeBuf);
      writeSync(fd, headerBuf);
      for (const chunk of contentChunks) {
        writeSync(fd, chunk);
      }
    } finally {
      closeSync(fd);
    }
    // 同目录 rename 保证同卷原子替换。
    renameSync(rewrittenPath, appAsarPath);
    // unpacked 内容不在 asar 内，无需重写；新 header 保留原节点指向。
    void unpackedRoot;
  } finally {
    rmSync(rewrittenPath, { force: true, recursive: true });
  }
  logger.log(
    `[afterPack] in-memory asar rewrite done references=${referencesRemoved} files=${filesChanged} maps=${mapsRemoved}`,
  );
  return { referencesRemoved, filesChanged, mapsRemoved, changed: true };
}

/**
 * 旧解包路径：asar extract → staging 清理（含可选平台裁剪）→ 重打包替换。
 *
 * 仅在启用 `pruneStagingDirectory`（`ZCODE_PRUNE_PACKAGED_PLATFORM_DEPENDENCIES=1` 的
 * 可选平台裁剪）时保留使用；默认主路径走 `rewriteAsarInMemory`。
 */
async function cleanupAsarViaExtract({
  appAsarPath,
  runAsarCommand,
  runTimedSync,
  runTimedAsync,
  replaceAppAsarFromStaging,
  pruneStagingDirectory,
  logger,
}) {
  mkdirSync(tmpdir(), { recursive: true });
  const stagingDir = mkdtempSync(resolve(tmpdir(), "zcode-app-asar-sourcemap-"));
  try {
    runTimedSync("afterPack:sourcemap-cleanup:asar-extract", () =>
      runAsarCommand(["extract", appAsarPath, stagingDir]),
    );
    const stripSummary = stripSourceMappingUrlCommentsInDirectory(stagingDir);
    const mapSummary = removeSourceMapFilesInDirectory(stagingDir);
    const pruneSummary = pruneStagingDirectory ? await pruneStagingDirectory(stagingDir) : null;
    if (
      stripSummary.referencesRemoved > 0 ||
      mapSummary.filesRemoved > 0 ||
      (pruneSummary?.packagesRemoved ?? 0) > 0
    ) {
      if (pruneSummary?.packagesRemoved > 0) {
        logger.log(
          `[afterPack] removed incompatible platform packages count=${pruneSummary.packagesRemoved}: ${pruneSummary.removedNames.join(", ")}`,
        );
      }
      logger.log(
        `[afterPack] stripped sourceMappingURL references=${stripSummary.referencesRemoved} files=${stripSummary.filesChanged} maps=${mapSummary.filesRemoved}`,
      );
      await runTimedAsync("afterPack:sourcemap-cleanup:asar-pack", () =>
        replaceAppAsarFromStaging({ sourceDir: stagingDir, appAsarPath }),
      );
    } else {
      logger.log("[afterPack] app.asar sourcemap cleanup found no references");
    }
  } finally {
    rmSync(stagingDir, { force: true, recursive: true });
  }
}

export async function cleanupPackagedSourcemaps({
  appAsarPath,
  resourcesDir,
  runAsarCommand,
  runTimedSync,
  runTimedAsync,
  replaceAppAsarFromStaging,
  pruneStagingDirectory = null,
  logger = console,
}) {
  if (existsSync(appAsarPath)) {
    if (pruneStagingDirectory) {
      // 平台裁剪按目录粒度操作 staging，保留原解包路径（可选开关，默认关闭）。
      await cleanupAsarViaExtract({
        appAsarPath,
        runAsarCommand,
        runTimedSync,
        runTimedAsync,
        replaceAppAsarFromStaging,
        pruneStagingDirectory,
        logger,
      });
    } else {
      // 内存重写是同步流程（Buffer 内定位改写 + 同步落盘），用 runTimedSync 计时。
      // 结果透传给调用方（UI 断言/测试依赖 changed 与计数）。
      return runTimedSync("afterPack:sourcemap-cleanup:in-memory-rewrite", () =>
        rewriteAsarInMemory({ appAsarPath, logger }),
      );
    }
  }

  const stripSummary = stripSourceMappingUrlCommentsInDirectory(resourcesDir);
  const mapSummary = removeSourceMapFilesInDirectory(resourcesDir);
  logger.log(
    `[afterPack] resources sourcemap cleanup references=${stripSummary.referencesRemoved} files=${stripSummary.filesChanged} maps=${mapSummary.filesRemoved}`,
  );
}
