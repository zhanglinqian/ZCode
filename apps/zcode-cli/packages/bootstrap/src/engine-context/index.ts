import { createHash } from "node:crypto";
import {
  createMessageId,
  createPartId,
  type MessageWithParts,
  type FilePart,
  type ToolPart,
} from "@zcode/contracts";
import { persistContextAttachments } from "./attachments.js";
import {
  engineContextSchema,
  type EngineContextImportInput,
  type EngineContextImportResult,
} from "./contract.js";

/** 调用方持有 session admission；只持久化历史，不执行模型/工具。重试仍需重新 hydrate runtime。 */
export async function importEngineContext(
  input: EngineContextImportInput,
): Promise<EngineContextImportResult> {
  const context = engineContextSchema.parse(input.context);
  if (!input.store.commitMessageBundle)
    throw new Error("Atomic context import storage is required");
  const session = await input.store.getSession(input.sessionId);
  if (!session || session.time.deleted !== undefined || session.directory !== input.workspacePath)
    throw new Error("Context import workspace mismatch");
  const existing = await input.store.messages({ sessionID: input.sessionId });
  const sha256 = createHash("sha256").update(JSON.stringify(context)).digest("hex");
  const prefix = `${input.sessionId}:context:${context.batchId}:`;
  let parentID = existing.findLast((message) => message.info.role === "user")?.info.id;
  let timestamp = existing.reduce(
    (latest, message) => Math.max(latest, message.info.time.created + 1),
    Date.now(),
  );
  // 修复依据：落库的消息 ID 经 createMessageId 加上 "msg_" 前缀，直接用裸前缀匹配永远找不到
  // 上一批次，摘要冲突检测因此从未触发；同批次换内容重试会被静默当作幂等重试接受。
  // 查找键与写入键必须走同一生成规则。
  const previousBatch = existing.find((message) =>
    message.info.id.startsWith(createMessageId(prefix)),
  );
  if (context.version === 2 && previousBatch) {
    const marker = previousBatch.parts.find((part) => part.type === "text")?.metadata
      ?.contextBatchSha256;
    if (marker !== sha256) throw new Error("Context import batch hash conflict");
  }
  const messages: MessageWithParts[] = await Promise.all(
    context.messages.map(async (message, index) => {
      const id = createMessageId(`${prefix}${index}`);
      const time = timestamp++;
      const metadata = {
        contextSource: context.source,
        contextBatchId: context.batchId,
        ...(context.version === 2 ? { contextBatchSha256: sha256 } : {}),
      };
      const info: MessageWithParts["info"] =
        message.role === "user"
          ? {
              id,
              sessionID: input.sessionId,
              role: "user",
              agent: context.source,
              time: { created: time },
              metadata,
            }
          : {
              id,
              sessionID: input.sessionId,
              role: "assistant",
              parentID: parentID ?? id,
              time: { created: time, completed: time },
              agent: context.source,
              mode: "build",
              path: { cwd: input.workspacePath, root: input.workspacePath },
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            };
      if (message.role === "user") parentID = id;
      const previous = existing.find((item) => item.info.id === id);
      const fileParts = await persistContextAttachments({
        attachments: message.attachments ?? [],
        artifactStore: input.artifactStore,
        sessionId: input.sessionId,
        messageId: id,
        prefix: `${prefix}${index}`,
        existingParts:
          previous?.parts.filter((part): part is FilePart => part.type === "file") ?? [],
      });
      const tools = await Promise.all(
        message.tools.map(async (tool, toolIndex): Promise<ToolPart> => {
          const previousTool = previous?.parts.find(
            (part): part is ToolPart =>
              part.type === "tool" &&
              part.id === createPartId(`${prefix}${index}:tool:${toolIndex}`),
          );
          const attachments = await persistContextAttachments({
            attachments: tool.attachments ?? [],
            artifactStore: input.artifactStore,
            sessionId: input.sessionId,
            messageId: id,
            prefix: `${prefix}${index}:tool:${toolIndex}`,
            existingParts:
              previousTool?.state.status === "completed"
                ? (previousTool.state.attachments ?? [])
                : [],
          });
          return {
            id: createPartId(`${prefix}${index}:tool:${toolIndex}`),
            sessionID: input.sessionId,
            messageID: id,
            type: "tool",
            callID: `${prefix}${tool.callId}`,
            tool: tool.name,
            state: tool.isError
              ? {
                  status: "error",
                  input: tool.input,
                  error: tool.output,
                  time: { start: time, end: time },
                }
              : {
                  status: "completed",
                  input: tool.input,
                  output: tool.output,
                  title: tool.name,
                  metadata: {
                    schemaVersion: 1,
                    ...metadata,
                    ...(attachments.length
                      ? {
                          modelContentLayout: [
                            { type: "text", text: tool.output },
                            ...attachments.map((_attachment, attachmentIndex) => ({
                              type: "attachment",
                              attachmentIndex,
                            })),
                          ],
                        }
                      : {}),
                  },
                  time: { start: time, end: time },
                  ...(attachments.length ? { attachments } : {}),
                },
          };
        }),
      );
      return {
        info,
        parts: [
          {
            id: createPartId(`${prefix}${index}:text`),
            sessionID: input.sessionId,
            messageID: id,
            type: "text",
            text: message.text,
            metadata,
          },
          ...fileParts,
          ...tools,
        ],
      };
    }),
  );
  const bundle = {
    sessionID: input.sessionId,
    messages,
    contextImport: {
      batchId: context.batchId,
      sha256,
      expectedLastMessageId: context.expectedLastMessageId,
    },
  };
  await input.store.commitMessageBundle(bundle);
  return { sha256, bundle };
}
