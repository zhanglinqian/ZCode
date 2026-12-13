import { open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute } from "node:path";
import { sanitizePathSegment } from "./execution-utils.js";

/** 临时目录下 Bash 输出的根前缀（与 node-execution-adapter-run.ts 的同名常量一致）。 */
const BASH_TEMP_DIRECTORY_PREFIX = "zcode-bash-";

/** Bash 输出文件可能落在的两种根，必须传创建执行器时给它的那两个选项的原值。 */
export interface BashOutputRoots {
  /** 降级根：执行器选项 `outputRootDir`。 */
  outputRootDir: string;
  /** 优先根：执行器选项 `bashOutputTempDir`；执行器没配时为 undefined。 */
  bashOutputTempDir?: string;
}

/**
 * 判定一个由会话库读出的 `serialization.artifactPath` 能否当作 Bash 输出文件来读。
 *
 * 用途：会话导出取回 Bash 完整输出（v4/conversation/bashOutputRead）。这个路径由执行器的
 * serializeOutput 一直在写，但协议注释明确说过它「不能用作读取原件的依据」——它的回落值
 * 可能来自工具输出对象，与实际落盘的文件没有必然关系。所以读之前用三道形态校验证明
 * 它确实是**这个会话、这一次调用**的输出文件，任何一道不过就拒绝：
 *
 *   1. 父目录名 === sanitizePathSegment(sessionId)
 *   2. 文件名 === sanitizePathSegment(toolCallId) + "-stdout.log"
 *   3. realpath 之后的根是两种合法根之一：
 *        <bashOutputTempDir>/zcode-bash-*   （node-execution-adapter-run.ts 的临时目录分支）
 *        <outputRootDir>                    （同文件 prepareBashOutput 的降级分支）
 *
 * 前两道按字面比对，第三道按 realpath 比对——符号链接指向别处时 realpath 会暴露真实位置，
 * 所以「目录名对、但目录本身是个指向 /etc 的链接」这种情况过不了第三道。
 *
 * ## 为什么根必须由调用方传入，而不是在这里现算
 *
 * 写入侧的根就是执行器的两个选项（NodeExecutionAdapterOptions），由创建执行器的调用方决定，
 * 这里没有任何办法从环境变量反推出同一个值：桌面端在设置里选了自定义数据目录后，
 * `ZCODE_DATA_BASE_DIR` 是「选中的 App 根」而 CLI 用的是「启动根」（两个变量），按环境
 * 变量现算会得到另一个目录——合法文件被全部判成非法、导出永远取不到全文且不报错。
 * 所以合法根只认创建执行器时传入的原值。
 *
 * 只读：本函数不改任何文件。返回 null 表示拒绝，不区分是哪一道没过（不告诉探测者猜中了哪一半）。
 */
export async function resolveReadableBashOutputPath(
  storedPath: string,
  ids: { sessionId: string; toolCallId: string },
  roots: BashOutputRoots,
): Promise<string | null> {
  // 必须是绝对路径：相对路径的 realpath 会随进程 cwd 漂移，无法可靠判定根。
  if (!isAbsolute(storedPath)) return null;
  const expectedDirectory = sanitizePathSegment(ids.sessionId);
  const expectedFile = `${sanitizePathSegment(ids.toolCallId)}-stdout.log`;
  if (basename(storedPath) !== expectedFile || basename(dirname(storedPath)) !== expectedDirectory) {
    return null;
  }

  let resolved: string;
  try {
    resolved = await realpath(storedPath);
  } catch {
    // 文件不存在（已被系统清理）或不可解析：对调用方就是「读不到」。
    return null;
  }
  // 真正的防线是下面这一行：路径里任何一级是符号链接，realpath 都会把它解析成真实位置，
  // 于是「字面上在 zcode-bash-XXX/<sessionId>/ 下、实际指向 /etc」这种情况会暴露出来。
  // 字面比对（上面）只是廉价的提前拒绝；能否读取以 realpath 之后的位置为准。
  if (basename(resolved) !== expectedFile || basename(dirname(resolved)) !== expectedDirectory) {
    return null;
  }
  const directory = dirname(resolved);
  const tempRoot = dirname(directory);
  // 根 1：<bashOutputTempDir>/zcode-bash-XXXXXX/<sessionId>/<file>
  //    directory = .../zcode-bash-XXXXXX/<sessionId>，tempRoot 是那个 zcode-bash-XXXXXX，
  //    它的父目录才是 bashOutputTempDir。三层缺一层都不是这个形态。
  if (
    roots.bashOutputTempDir !== undefined &&
    basename(tempRoot).startsWith(BASH_TEMP_DIRECTORY_PREFIX) &&
    isDirectChildOf(tempRoot, await resolveExistingPath(roots.bashOutputTempDir))
  ) {
    return resolved;
  }
  // 根 2：<outputRootDir>/<sessionId>/<file>
  return isDirectChildOf(directory, await resolveExistingPath(roots.outputRootDir))
    ? resolved
    : null;
}

/**
 * 两个合法根也 realpath 一次，让它们与「realpath 之后的文件位置」处于同一形态再比较：
 * macOS 上 /var 是 /private/var 的链接，不解析的话临时根永远对不上。
 * 根不存在时（从未落盘过）保留原值——此时文件也不可能存在，比较结果必然是不通过。
 */
async function resolveExistingPath(value: string): Promise<string> {
  try {
    return await realpath(value);
  } catch {
    return value;
  }
}

/** `child` 是否是 `parent` 的直接子目录。Windows 上大小写不敏感；两种平台的分隔符都可混用。 */
function isDirectChildOf(child: string, parent: string): boolean {
  const normalizePath = (value: string) => {
    const unified = value.split(/[\\/]/u).join("/").replace(/\/+$/u, "");
    return process.platform === "win32" ? unified.toLowerCase() : unified;
  };
  return dirname(normalizePath(child)) === normalizePath(parent);
}

/** 一次分片读的结果。`nextOffset` 为 null 表示这一片已到文件末尾。 */
export interface BashOutputFileRange {
  bytes: Uint8Array;
  /** 固定为 text/plain：Bash 输出文件是合并后的 stdout+stderr 文本。 */
  contentType: "text/plain";
  totalBytes: number;
  nextOffset: number | null;
}

/**
 * 按 [offset, offset + limit) 读一个已通过 {@link resolveReadableBashOutputPath} 校验的输出文件。
 *
 * 分片而不是整读：Bash 输出文件没有体积上限（执行器的落盘上限是 5 GB），整读会把进程撑爆。
 * 短读处理与工具原件的分片读（adapters/storage 的 readToolResultArtifactRange）一致——循环到
 * 读满或确实无更多字节；文件在两次分片之间被系统清掉时抛错，由调用方归一成「读不到」。
 * 只读：本函数只以 "r" 打开文件，不创建、不改写。
 */
export async function readBashOutputFileRange(
  path: string,
  range: { offset: number; limit: number },
): Promise<BashOutputFileRange | undefined> {
  if (!Number.isSafeInteger(range.offset) || range.offset < 0) return undefined;
  if (!Number.isSafeInteger(range.limit) || range.limit <= 0) return undefined;
  const handle = await open(path, "r");
  try {
    const totalBytes = (await handle.stat()).size;
    const start = Math.min(range.offset, totalBytes);
    const length = Math.min(range.limit, totalBytes - start);
    const bytes = Buffer.alloc(length);
    let readSoFar = 0;
    while (readSoFar < length) {
      const { bytesRead } = await handle.read(bytes, readSoFar, length - readSoFar, start + readSoFar);
      if (bytesRead === 0) break;
      readSoFar += bytesRead;
    }
    const nextOffset = start + readSoFar;
    return {
      bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, readSoFar),
      contentType: "text/plain",
      totalBytes,
      nextOffset: nextOffset < totalBytes ? nextOffset : null,
    };
  } finally {
    await handle.close();
  }
}
