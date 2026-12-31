import { createHash } from "node:crypto";
import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute } from "node:path";
import { CoreErrorType, createCoreError, parseImageDataUrl } from "@zcode/contracts";
import type {
  ModelInputMessage,
  ModelMessageContent,
  ModelMessageContentBlock,
  ModelRequest,
} from "@zcode/contracts";

import { projectCodexToolOutput, type CodexOutputContext } from "./output.js";

type InputText = { type: "input_text"; text: string };
type InputImage = {
  type: "input_image";
  image_url: string;
  detail?: "auto" | "low" | "high" | "original";
};
type Content = InputText | InputImage;
type TurnInput =
  | { type: "text"; text: string }
  | { type: "image"; url: string; detail?: InputImage["detail"] };

function unavailableAttachmentError() {
  return createCoreError(
    CoreErrorType.ModelError,
    "Codex attachment original is unavailable; history was not sent",
    {
      context: { reason: "attachment_original_unavailable", source: "codex" },
      recoverable: false,
      retryable: false,
    },
  );
}

function callId(id: string): string {
  return "call_" + createHash("sha256").update(id).digest("hex").slice(0, 40);
}

async function fileReference(
  block: Extract<ModelMessageContentBlock, { type: "file" | "video" }>,
): Promise<string> {
  const path = block.source?.path;
  const sourceUri = block.source?.uri ?? (block.type === "file" ? block.uri : undefined);
  const uri = sourceUri && /^(?:zcode-artifact|https?):/iu.test(sourceUri) ? sourceUri : undefined;
  const text = block.type === "file" ? block.text : undefined;
  if (path) {
    if (!isAbsolute(path))
      throw new Error("Codex attachment path must be absolute on the target Host");
    // 路径来自目标 Host 的附件物化；在新 turn 前验证，不能成功导入一个已失效的原件引用。
    if (!(await stat(path)).isFile()) throw new Error("Codex attachment original is not a file");
    await access(path, constants.R_OK);
  }
  const remoteUri = uri && /^https?:\/\//iu.test(uri) ? uri : undefined;
  if (
    !path &&
    !remoteUri &&
    (("dataUrl" in block && block.dataUrl) || uri?.startsWith("zcode-artifact://"))
  )
    throw unavailableAttachmentError();
  if (!path && !remoteUri && !text) throw unavailableAttachmentError();
  const metadata = {
    mediaType: block.mediaType,
    ...(block.type === "file" && block.name ? { name: block.name } : {}),
    ...(path ? { path } : {}),
    ...(uri ? { uri } : {}),
  };
  return [
    text,
    `[Attachment original: ${JSON.stringify(metadata)}]`,
    "This is a file reference, not decoded media. Use the available tools to inspect the original when needed; do not claim to have read it without doing so.",
  ]
    .filter(Boolean)
    .join("\n");
}

async function contentBlocks(content: ModelMessageContent): Promise<Content[]> {
  if (typeof content === "string") return content ? [{ type: "input_text", text: content }] : [];
  const result: Content[] = [];
  for (const block of content) {
    switch (block.type) {
      case "text":
        if (block.text) result.push({ type: "input_text", text: block.text });
        break;
      case "reasoning":
        // 供应商私有推理/签名不能跨引擎伪造；可见文本和工具结果保持原角色。
        break;
      case "image": {
        const image = parseImageDataUrl(block.dataUrl);
        if (!image) throw new Error("Codex image attachment must contain valid inline image data");
        result.push({
          type: "input_image",
          image_url: image.dataUrl,
          ...(block.detail ? { detail: block.detail } : {}),
        });
        break;
      }
      case "file":
      case "video":
        result.push({ type: "input_text", text: await fileReference(block) });
        break;
      case "resource_link":
        result.push({
          type: "input_text",
          text: `[Resource link: ${JSON.stringify({ uri: block.uri, name: block.name, title: block.title })}]`,
        });
        break;
      case "tool_reference":
        result.push({ type: "input_text", text: `[Historical tool reference: ${block.toolName}]` });
        break;
      default:
        throw new Error("Unsupported Codex context block; history was not sent");
    }
  }
  return result;
}

/** 请求副本投影；不改变 SessionStore 的原消息、artifact URI 或已结算工具角色。 */
export async function createCodexHistory(
  request: ModelRequest,
  context?: CodexOutputContext,
): Promise<{ items: Record<string, unknown>[]; input: TurnInput[] }> {
  const messages = request.messages;
  const lastUser = messages.findLastIndex(
    (message) => message.role === "user" && !message.toolCallId,
  );
  if (lastUser < 0) throw new Error("Codex engine requires a user input boundary");
  const items: Record<string, unknown>[] = [];
  const open = new Set<string>();
  const projected = await Promise.all(messages.map((message) => contentBlocks(message.content)));
  for (const [index, message] of messages.entries()) {
    if (index === lastUser) continue;
    const content = projected[index]!;
    if (message.role === "tool" || message.toolCallId) {
      if (!message.toolCallId || !open.delete(message.toolCallId))
        throw new Error("Unpaired tool history cannot be imported to Codex");
      items.push({
        type: "function_call_output",
        call_id: callId(message.toolCallId),
        output: await Promise.all(
          content.map(async (block) =>
            block.type === "input_text"
              ? {
                  ...block,
                  text: await projectCodexToolOutput(
                    block.text,
                    message.toolName ?? "CodexTool",
                    context,
                    request.abortSignal,
                  ),
                }
              : block,
          ),
        ),
      });
      continue;
    }
    const role = message.role === "system" ? "developer" : message.role;
    if (content.length)
      items.push({ type: "message", role, content: assistantContent(message, content) });
    for (const call of message.toolCalls ?? []) {
      if (open.has(call.id)) throw new Error("Duplicate tool history");
      open.add(call.id);
      const validName = /^[a-zA-Z0-9_-]{1,64}$/u.test(call.name);
      const originalArguments = JSON.stringify(
        validName ? call.input : { originalToolName: call.name, input: call.input },
      );
      const projectedArguments = await projectCodexToolOutput(
        originalArguments,
        call.name,
        context,
        request.abortSignal,
      );
      items.push({
        type: "function_call",
        name: validName
          ? call.name
          : "historical_" + createHash("sha256").update(call.name).digest("hex").slice(0, 32),
        call_id: callId(call.id),
        arguments:
          projectedArguments === originalArguments
            ? originalArguments
            : JSON.stringify({ historicalInput: projectedArguments }),
      });
    }
  }
  if (open.size) throw new Error("Unsettled tool history cannot be imported to Codex");
  const input: TurnInput[] = projected[lastUser]!.map((block) =>
    block.type === "input_image"
      ? { type: "image", url: block.image_url, ...(block.detail ? { detail: block.detail } : {}) }
      : { type: "text", text: block.text },
  );
  if (!input.length) throw new Error("Codex engine requires visible user content");
  return { items, input };
}
function assistantContent(
  message: ModelInputMessage,
  content: Content[],
): (Content | { type: "output_text"; text: string })[] {
  return message.role === "assistant"
    ? content.map((block) =>
        block.type === "input_text" ? { type: "output_text", text: block.text } : block,
      )
    : content;
}
