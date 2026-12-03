import { createHash } from "node:crypto";
import { createMessageId, createPartId, type MessageWithParts } from "@zcode/contracts";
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
  const messages: MessageWithParts[] = context.messages.map((message, index) => {
    const id = createMessageId(`${prefix}${index}`);
    const time = timestamp++;
    const metadata = { contextSource: context.source, contextBatchId: context.batchId };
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
        ...message.tools.map((tool, toolIndex): MessageWithParts["parts"][number] => ({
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
                metadata: { schemaVersion: 1, ...metadata },
                time: { start: time, end: time },
              },
        })),
      ],
    };
  });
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
