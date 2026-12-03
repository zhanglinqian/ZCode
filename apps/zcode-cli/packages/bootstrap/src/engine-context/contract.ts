import { z } from "zod";
import type { MessageCommitBundle, SessionId, SessionStorePort } from "@zcode/contracts";

const toolSchema = z
  .object({
    callId: z.string().min(1),
    name: z.string().min(1),
    input: z.record(z.string(), z.unknown()),
    output: z.string(),
    isError: z.boolean(),
  })
  .strict();
const messageSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    text: z.string(),
    tools: z.array(toolSchema).default([]),
  })
  .strict()
  .superRefine((message, ctx) => {
    if (message.role === "user" && message.tools.length)
      ctx.addIssue({ code: "custom", message: "User messages cannot own historical tools" });
  });
/** 只允许已结算文本与工具；未知字段（含附件和隐藏推理）严格拒绝，不能静默丢上下文。 */
export const engineContextSchema = z
  .object({
    version: z.literal(1),
    source: z.enum(["codex", "zcode"]),
    batchId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u),
    expectedLastMessageId: z.string().min(1).nullable(),
    messages: z.array(messageSchema).min(1),
  })
  .strict()
  .superRefine((batch, ctx) => {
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
  store: Pick<SessionStorePort, "commitMessageBundle" | "messages" | "getSession">;
}
export interface EngineContextImportResult {
  sha256: string;
  bundle: MessageCommitBundle;
}
