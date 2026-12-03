import {
  createPartId,
  type FilePart,
  type MessageId,
  type SessionId,
  type ToolArtifactStorePort,
} from "@zcode/contracts";
import type { EngineAttachment } from "./contract.js";

/** 只接受本次经过 schema 校验的原件；不信任外部进程提供的路径或 artifact URI。 */
export async function persistContextAttachments(input: {
  attachments: EngineAttachment[];
  artifactStore?: ToolArtifactStorePort;
  sessionId: SessionId;
  messageId: MessageId;
  prefix: string;
  existingParts: FilePart[];
}): Promise<FilePart[]> {
  if (input.attachments.length && !input.artifactStore)
    throw new Error("Context attachments require the session artifact store");
  const result: FilePart[] = [];
  for (const [index, attachment] of input.attachments.entries()) {
    const id = createPartId(`${input.prefix}:attachment:${index}`);
    const previous = input.existingParts.find((part) => part.id === id);
    if (previous) {
      const original = await input.artifactStore!.readToolResultArtifact({ uri: previous.url });
      if (original.content !== attachment.dataUrl)
        throw new Error("Context import attachment hash conflict");
      result.push(previous);
      continue;
    }
    const artifact = await input.artifactStore!.writeToolResultArtifact({
      sessionId: input.sessionId,
      toolCallId: id,
      toolName: "engine-context-attachment",
      content: attachment.dataUrl,
      contentType: "text/plain",
      retention: "session",
    });
    const mediaType = attachment.mediaType.toLowerCase();
    const native =
      mediaType.startsWith("image/") ||
      mediaType.startsWith("video/") ||
      mediaType === "application/pdf";
    result.push({
      id,
      sessionID: input.sessionId,
      messageID: input.messageId,
      type: "file",
      mime: mediaType,
      ...(attachment.name ? { filename: attachment.name } : {}),
      url: artifact.uri,
      metadata: {
        artifactUri: artifact.uri,
        storageKind: "artifact",
        recoverability: "provider_ready",
        sizeBytes: Buffer.from(
          attachment.dataUrl.slice(attachment.dataUrl.indexOf(",") + 1),
          "base64",
        ).length,
        ...(!native
          ? {
              pathReferenceText: `[Attached original file: ${JSON.stringify({ name: attachment.name, mediaType })}]`,
            }
          : {}),
      },
    });
  }
  return result;
}
