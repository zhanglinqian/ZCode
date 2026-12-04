import { createHash } from "node:crypto";
import { dropLeadingLowSurrogate, dropTrailingHighSurrogate } from "@zcode/contracts";
import type { CodexEngineOptions } from "./contract.js";

export type CodexOutputContext = Pick<CodexEngineOptions, "artifactStore" | "sessionId">;

/** 只投影模型副本：先保存原件，不能靠截断销毁 lint 或 Base64 结果。 */
export async function projectCodexToolOutput(
  text: string,
  toolName: string,
  context?: CodexOutputContext,
  signal?: AbortSignal,
): Promise<string> {
  if (Buffer.byteLength(text, "utf8") <= 30_000 || !context?.artifactStore) return text;
  signal?.throwIfAborted();
  try {
    const artifact = await context.artifactStore.writeToolResultArtifact(
      {
        sessionId: context.sessionId,
        // 摘要用于关联同一原文，不用可能跨 thread 重复的上游调用 ID。
        toolCallId: `codex-output-${createHash("sha256").update(text).digest("hex")}`,
        toolName,
        content: text,
        contentAddressed: true,
        contentType: "text/plain",
        retention: "session",
      },
      { signal },
    );
    if (!artifact.path) return text;
    const head = dropTrailingHighSurrogate(text.slice(0, 1000));
    const tail = dropLeadingLowSurrogate(text.slice(-1000));
    return [
      "<persisted-output>",
      `Output too large (${artifact.bytes} bytes). Full output saved to: ${artifact.path}`,
      "Preview (first and last 1000 characters):",
      head,
      "... [middle omitted; read the original file when needed] ...",
      tail,
      "</persisted-output>",
    ].join("\n");
  } catch {
    signal?.throwIfAborted();
    // 落盘失败时保留完整结果；不能制造一个读不到原件的成功截断。
    return text;
  }
}
