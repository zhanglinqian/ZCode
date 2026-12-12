// 会话导出的文件名：`<会话标题>-<会话 ID>.md`。
// 会话 ID 全局唯一，所以同一会话重复导出覆盖同一个文件，不同会话不会重名。

const MAX_TITLE_STEM_LENGTH = 120;
/**
 * 整个文件名的 UTF-8 字节上限。文件系统对单个路径段的限制并不统一：APFS / HFS+ / exFAT / NTFS
 * 按 255 个 UTF-16 单元计，而 Linux 的 ext4 按 255 **字节**计。标题是用户与模型可控的，
 * 纯中文标题 120 个码元就是 360 字节，在 Linux 上会 ENAMETOOLONG 导致导出失败。
 * 这里取对所有平台都安全的字节上限，并留出余量。
 */
const MAX_FILE_NAME_BYTES = 240;
/**
 * 会话 ID 段的字节上限。会话 ID 是 `sess_<uuid>`（41 字节），远在其下，正常永远不会被截；
 * 上限只兜住畸形超长的 ID——此时「导出成功」优先于「ID 完整」，截断后仍保留 ID 前缀。
 */
const MAX_SESSION_ID_SEGMENT_BYTES = 96;
const FILE_NAME_SEPARATOR = "-";
const CONVERSATION_EXPORT_EXTENSION = "md";
const UNTITLED_FALLBACK = "conversation";
const SESSION_ID_FALLBACK = "session";
// Windows 与 macOS 文件名都不允许的字符，加上控制字符（含换行、制表）。与 browserPageExport 同一集合。
const UNSAFE_FILE_NAME_CHARS = /[\\/:*?"<>|\p{Cc}]+/gu;

const utf8Encoder = new TextEncoder();

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

/**
 * 按码点截到不超过 maxBytes 个 UTF-8 字节，不切断多字节字符。
 * 按码点遍历：代理对（emoji 等）作为一个整体，不会被切成半个。
 */
function truncateToUtf8Bytes(value: string, maxBytes: number): string {
  if (utf8ByteLength(value) <= maxBytes) return value;
  let end = 0;
  let bytes = 0;
  for (const char of value) {
    const charBytes = utf8ByteLength(char);
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    end += char.length;
  }
  return value.slice(0, end);
}

function sanitizeFileStem(value: string, maxLength: number): string {
  return value
    .replace(UNSAFE_FILE_NAME_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength)
    .trim();
}

/**
 * 会话 ID 段的清洗：按单个空格折叠后把空白替换成 `-`，保证整段不含分隔符。
 * 这里不依赖 `sess_<uuid>` 格式，只保证结果非空、文件系统安全且不超过字节上限。
 */
function sanitizeSessionIdSegment(sessionId: string): string {
  const cleaned = sanitizeFileStem(sessionId, 128).replace(/\s+/g, "-");
  return truncateToUtf8Bytes(cleaned, MAX_SESSION_ID_SEGMENT_BYTES) || SESSION_ID_FALLBACK;
}

/** 导出文件名（含扩展名）。标题为空或清洗后为空时退回 `conversation`。 */
export function conversationExportFileName(title: string, sessionId: string): string {
  const sessionIdSegment = sanitizeSessionIdSegment(sessionId);
  const suffix = `${FILE_NAME_SEPARATOR}${sessionIdSegment}.${CONVERSATION_EXPORT_EXTENSION}`;
  // 后缀（分隔符 + 会话 ID + 扩展名）不可省，标题段只能用剩余预算；正常会话 ID 下约剩 196 字节。
  const titleBudgetBytes = MAX_FILE_NAME_BYTES - utf8ByteLength(suffix);
  const titleStem = truncateToUtf8Bytes(
    sanitizeFileStem(title, MAX_TITLE_STEM_LENGTH),
    Math.max(titleBudgetBytes, 0),
  ).trim();
  // 回退词也受同一预算约束：放不下时宁可不要标题，也不让总长越界。
  const resolvedTitle =
    utf8ByteLength(UNTITLED_FALLBACK) <= titleBudgetBytes ? titleStem || UNTITLED_FALLBACK : titleStem;
  return `${resolvedTitle}${suffix}`;
}
