/**
 * 极简 YAML 子集解析：只用于读取 `~/.minimax/config.yaml` 的 provider/models/defaultModel。
 * 支持嵌套映射、块序列（`- 标量` / `- key: value`）、流序列 `[a, b]`、引号字符串、数字、布尔与 null，
 * 不支持锚点、多行文本块与流映射。解析失败由调用方回退到 `defaultModel` 单模型；不新增 yaml 依赖。
 */
export type YamlValue = string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue };

interface Line {
  indent: number;
  text: string;
}

function tokenize(text: string): Line[] {
  const lines: Line[] = [];
  for (const raw of text.split(/\r?\n/u)) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    lines.push({ indent: raw.length - raw.trimStart().length, text: raw.trim() });
  }
  return lines;
}

function stripComment(text: string): string {
  let quote: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === quote && text[index - 1] !== "\\") quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "#" && (index === 0 || text[index - 1] === " ")) return text.slice(0, index).trimEnd();
  }
  return text.trimEnd();
}

function parseScalar(text: string): YamlValue {
  const value = text.trim();
  if (value === "" || value === "~" || value === "null") return null;
  if (/^(true|false)$/iu.test(value)) return value.toLowerCase() === "true";
  if (/^-?\d+(?:\.\d+)?$/u.test(value)) return Number(value);
  if (
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2) ||
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2)
  )
    return value.slice(1, -1);
  if (value.startsWith("[") && value.endsWith("]")) {
    const inner = value.slice(1, -1).trim();
    return inner ? inner.split(",").map((item) => parseScalar(item)) : [];
  }
  return value;
}

const isItem = (text: string) => text === "-" || text.startsWith("- ");

function parseBlock(lines: Line[], cursor: { index: number }, indent: number): YamlValue {
  const first = lines[cursor.index];
  if (!first || first.indent < indent) return null;
  if (isItem(first.text)) {
    const items: YamlValue[] = [];
    while (cursor.index < lines.length && lines[cursor.index].indent === indent && isItem(lines[cursor.index].text)) {
      const item = lines[cursor.index];
      const rest = item.text === "-" ? "" : item.text.slice(2).trim();
      cursor.index += 1;
      if (!rest) {
        items.push(parseBlock(lines, cursor, indent + 1));
        continue;
      }
      const keyValue = /^("[^"]+"|'[^']+'|[^:]+):\s*(.*)$/u.exec(rest);
      if (keyValue) {
        // "- key: value" 是映射的 first line：作为虚拟行放回，让映射解析器统一处理。
        lines.splice(cursor.index, 0, { indent: indent + 2, text: rest });
        items.push(parseBlock(lines, cursor, indent + 2));
      } else items.push(parseScalar(rest));
    }
    return items;
  }
  const result: { [key: string]: YamlValue } = {};
  while (cursor.index < lines.length && lines[cursor.index].indent === indent) {
    const match = /^("[^"]+"|'[^']+'|[^:]+):\s*(.*)$/u.exec(lines[cursor.index].text);
    if (!match) {
      cursor.index += 1;
      continue;
    }
    const key = match[1].trim().replace(/^["']|["']$/gu, "");
    const rest = stripComment(match[2]).trim();
    cursor.index += 1;
    if (rest) result[key] = parseScalar(rest);
    else {
      const next = lines[cursor.index];
      if (next && next.indent > indent) result[key] = parseBlock(lines, cursor, next.indent);
      else if (next && next.indent === indent && isItem(next.text)) result[key] = parseBlock(lines, cursor, indent);
      else result[key] = null;
    }
  }
  return result;
}

export function parseYamlSubset(text: string): YamlValue {
  const lines = tokenize(text);
  if (!lines.length) return {};
  const cursor = { index: 0 };
  return parseBlock(lines, cursor, lines[0].indent) ?? {};
}
