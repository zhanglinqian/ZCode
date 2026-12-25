import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@zcode/shared/node";

const DEEPSEEK_KEY = "DEEPSEEK_API_KEY";

function dshHome(env: NodeJS.ProcessEnv): string {
  const directory = env.DSH_HOME?.trim() || join(homedir(), ".dsh");
  if (!isAbsolute(directory)) throw Error("DSH_HOME must be absolute");
  return directory;
}

export function dshCredentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(dshHome(env), ".credentials.yaml");
}

function normalizeKey(apiKey: string): string {
  const normalized = apiKey.trim();
  if (!normalized || /[\r\n]/u.test(normalized) || normalized.includes("\u0000"))
    throw Error("Invalid DeepSeek API key");
  return normalized;
}

function quoteYaml(value: string): string {
  return JSON.stringify(value);
}

function parseYamlScalar(raw: string): string | undefined {
  const value = raw.trim();
  if (!value) return undefined;
  if (value.startsWith('"')) {
    let escaped = false;
    for (let index = 1; index < value.length; index += 1) {
      const char = value[index];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        continue;
      }
      if (char === '"') {
        try {
          const parsed: unknown = JSON.parse(value.slice(0, index + 1));
          return typeof parsed === "string" ? parsed : undefined;
        } catch {
          return undefined;
        }
      }
    }
    return undefined;
  }
  if (value.startsWith("'")) {
    const end = value.indexOf("'", 1);
    return end > 0 ? value.slice(1, end) : undefined;
  }
  const comment = value.search(/\s+#/u);
  return (comment >= 0 ? value.slice(0, comment) : value).trim() || undefined;
}

function refsBlock(lines: string[]): { index: number; end: number } | undefined {
  const index = lines.findIndex((line) => /^refs\s*:\s*(?:\{\s*\}|#.*)?$/u.test(line));
  if (index < 0) return undefined;
  let end = index + 1;
  while (end < lines.length) {
    const line = lines[end]!;
    if (!line.trim() || line.trimStart().startsWith("#")) {
      end += 1;
      continue;
    }
    if (!/^\s/u.test(line)) break;
    end += 1;
  }
  return { index, end };
}

function keyLine(lines: string[], block: { index: number; end: number }) {
  for (let index = block.index + 1; index < block.end; index += 1) {
    const line = lines[index]!;
    const match = /^(\s+)(?:["']?)DEEPSEEK_API_KEY(?:["']?)\s*:/u.exec(line);
    if (match) return { index, indent: match[1]! };
  }
  return undefined;
}

function setStoredKey(content: string, value: string): string {
  const entry = `${DEEPSEEK_KEY}: ${quoteYaml(value)}`;
  if (!content.trim()) return `version: 1\nrefs:\n  ${entry}\n`;
  const lines = content.replace(/\r\n/gu, "\n").split("\n");
  if (!lines.some((line) => /^version\s*:\s*1\s*(?:#.*)?$/u.test(line)))
    throw Error("Unsupported DSH credentials format");
  const block = refsBlock(lines);
  if (!block) {
    while (lines.length && lines[lines.length - 1] === "") lines.pop();
    lines.push("refs:", `  ${entry}`, "");
  } else {
    if (/^refs\s*:\s*\{\s*\}/u.test(lines[block.index]!)) lines[block.index] = "refs:";
    const existing = keyLine(lines, block);
    if (existing) lines[existing.index] = `${existing.indent}${entry}`;
    else lines.splice(block.index + 1, 0, `  ${entry}`);
  }
  return lines.join("\n").replace(/\n*$/u, "\n");
}

function clearStoredKey(content: string): string {
  if (!content.trim()) return content;
  const lines = content.replace(/\r\n/gu, "\n").split("\n");
  const block = refsBlock(lines);
  if (!block) return content;
  const existing = keyLine(lines, block);
  if (!existing) return content;
  const remaining = lines
    .slice(block.index + 1, block.end)
    .filter((_, offset) => block.index + 1 + offset !== existing.index)
    .some((line) => /^\s+\S/u.test(line));
  lines.splice(existing.index, 1);
  if (!remaining) {
    // 删除唯一 ref 后，block.end 仍是删除前的行号；只收紧 refs 头，避免误删 records 节标题。
    lines[block.index] = "refs: {}";
  }
  return lines.join("\n").replace(/\n*$/u, "\n");
}

/** 只读 DSH 官方 credential-seam 文件中的 refs 值；不记录、不回传该值。 */
export async function readDshStoredApiKey(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  try {
    const content = await readFile(dshCredentialsPath(env), "utf8");
    const lines = content.replace(/\r\n/gu, "\n").split("\n");
    const block = refsBlock(lines);
    if (!block) return undefined;
    const existing = keyLine(lines, block);
    if (!existing) return undefined;
    const line = lines[existing.index]!;
    const colon = line.indexOf(":", existing.indent.length);
    return parseYamlScalar(line.slice(colon + 1));
  } catch {
    return undefined;
  }
}

/** DSH 凭据优先级与官方 credential layer 一致：已保存文件优先于启动环境。 */
export async function resolveDshApiKey(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const stored = await readDshStoredApiKey(env);
  return stored?.trim() || env.DEEPSEEK_API_KEY?.trim() || undefined;
}

export async function readDshCredentialInfo(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ credential: "configured" | "missing"; credentialClearable: boolean }> {
  const stored = await readDshStoredApiKey(env);
  const configured = !!stored?.trim() || !!env.DEEPSEEK_API_KEY?.trim();
  return { credential: configured ? "configured" : "missing", credentialClearable: !!stored?.trim() };
}

export async function readDshCredentialState(
  env: NodeJS.ProcessEnv = process.env,
): Promise<"configured" | "missing"> {
  return (await readDshCredentialInfo(env)).credential;
}

export async function setDshApiKey(
  apiKey: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const value = normalizeKey(apiKey);
  const path = dshCredentialsPath(env);
  await withFileLock(path, async () => {
    let current = "";
    try {
      current = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await atomicWritePrivateTextFile(path, setStoredKey(current, value));
  });
}

export async function clearDshApiKey(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const path = dshCredentialsPath(env);
  await withFileLock(path, async () => {
    let current: string;
    try {
      current = await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const next = clearStoredKey(current);
    if (next !== current) await atomicWritePrivateTextFile(path, next);
  });
}
