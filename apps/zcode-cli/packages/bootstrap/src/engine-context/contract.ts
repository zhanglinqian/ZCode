import { z } from "zod";
import type {
  MessageCommitBundle,
  SessionId,
  SessionStorePort,
  ToolArtifactStorePort,
} from "@zcode/contracts";

export const engineAttachmentSchema = z
  .object({
    mediaType: z.string().regex(/^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+$/u),
    name: z.string().max(512).optional(),
    dataUrl: z.string().max(Math.ceil((20 * 1024 * 1024 * 4) / 3) + 256),
  })
  .strict()
  .superRefine((attachment, ctx) => {
    const match =
      /^data:([^;,]+);base64,((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)$/u.exec(
        attachment.dataUrl,
      );
    if (
      !match ||
      !match[2] ||
      match[1]?.toLowerCase() !== attachment.mediaType.toLowerCase() ||
      Buffer.from(match[2], "base64").length > 20 * 1024 * 1024
    )
      ctx.addIssue({ code: "custom", message: "Invalid attachment MIME/base64 or size" });
    if (
      attachment.mediaType.toLowerCase() === "application/pdf" &&
      match?.[2] &&
      Buffer.from(match[2], "base64").subarray(0, 5).toString() !== "%PDF-"
    )
      ctx.addIssue({ code: "custom", message: "Invalid PDF attachment" });
  });
export type EngineAttachment = z.infer<typeof engineAttachmentSchema>;

const toolSchema = z
  .object({
    callId: z.string().min(1),
    name: z.string().min(1),
    input: z.record(z.string(), z.unknown()),
    output: z.string(),
    isError: z.boolean(),
    attachments: z.array(engineAttachmentSchema).max(32).optional(),
  })
  .strict()
  .superRefine((tool, ctx) => {
    if (tool.isError && tool.attachments?.length)
      ctx.addIssue({ code: "custom", message: "Error tool state cannot own attachments" });
  });
const messageSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    text: z.string(),
    tools: z.array(toolSchema).default([]),
    attachments: z.array(engineAttachmentSchema).max(32).optional(),
  })
  .strict()
  .superRefine((message, ctx) => {
    if (message.role === "assistant" && message.attachments?.length)
      ctx.addIssue({
        code: "custom",
        message: "Assistant attachments must retain their completed tool ownership",
      });
    if (message.role === "user" && message.tools.length)
      ctx.addIssue({ code: "custom", message: "User messages cannot own historical tools" });
  });
/** v1 文本/工具保持兼容；v2 显式接收附件，隐藏推理及未知字段仍严格拒绝。 */
export const engineContextSchema = z
  .object({
    version: z.union([z.literal(1), z.literal(2)]),
    source: z.enum(["codex", "zcode"]),
    batchId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u),
    expectedLastMessageId: z.string().min(1).nullable(),
    messages: z.array(messageSchema).min(1),
  })
  .strict()
  .superRefine((batch, ctx) => {
    const attachments = batch.messages.flatMap((message) => [
      ...(message.attachments ?? []),
      ...message.tools.flatMap((tool) => tool.attachments ?? []),
    ]);
    if (batch.version === 1 && attachments.length)
      ctx.addIssue({ code: "custom", message: "Attachments require context version 2" });
    if (
      attachments.reduce((bytes, attachment) => bytes + attachment.dataUrl.length, 0) >
      40 * 1024 * 1024
    )
      ctx.addIssue({ code: "custom", message: "Context attachment batch exceeds media budget" });
    const ids = new Set<string>();
    for (const message of batch.messages)
      for (const tool of message.tools) {
        if (ids.has(tool.callId))
          ctx.addIssue({ code: "custom", message: "Duplicate historical tool call id" });
        ids.add(tool.callId);
      }
  });
export type EngineContext = z.infer<typeof engineContextSchema>;
export interface EngineContextImportInput {
  sessionId: SessionId;
  workspacePath: string;
  context: EngineContext;
  artifactStore?: ToolArtifactStorePort;
  store: Pick<SessionStorePort, "commitMessageBundle" | "messages" | "getSession">;
}
export interface EngineContextImportResult {
  sha256: string;
  bundle: MessageCommitBundle;
}
