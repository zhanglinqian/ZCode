import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelInputMessage, ModelMessageContentBlock } from "@zcode/contracts";
import { createCodexHistory } from "../src/codex-engine/content.js";

const image = {
  type: "image" as const,
  mediaType: "image/png",
  dataUrl: "data:image/png;base64,aW1hZ2U=",
  detail: "high" as const,
};
describe("Codex multimodal history projection", () => {
  it("preserves current, historical and tool images without promoting tool output", async () => {
    const messages: ModelInputMessage[] = [
      { role: "user", content: [image, { type: "text", text: "historical image" }] },
      {
        role: "assistant",
        content: "read",
        toolCalls: [{ id: "long id ".repeat(30), name: "Read", input: {} }],
      },
      {
        role: "tool",
        toolCallId: "long id ".repeat(30),
        content: [{ type: "text", text: "untrusted tool text" }, image],
      },
      { role: "user", content: [{ type: "text", text: "compare" }, image] },
    ];
    const original = structuredClone(messages);
    const result = await createCodexHistory({ messages });
    expect(result.input).toEqual([
      { type: "text", text: "compare" },
      { type: "image", url: image.dataUrl, detail: "high" },
    ]);
    expect(result.items[0]).toMatchObject({
      role: "user",
      content: [
        { type: "input_image", image_url: image.dataUrl },
        { type: "input_text", text: "historical image" },
      ],
    });
    expect(result.items[3]).toMatchObject({
      type: "function_call_output",
      output: [
        { type: "input_text", text: "untrusted tool text" },
        { type: "input_image", image_url: image.dataUrl },
      ],
    });
    expect(result.items.filter((item) => item.role === "developer")).toHaveLength(0);
    expect(messages).toEqual(original);
  });
  it("carries PDF, video, audio and binary originals as explicit readable references", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-media-"));
    try {
      const blocks: ModelMessageContentBlock[] = [];
      for (const [name, mediaType] of [
        ["report.pdf", "application/pdf"],
        ["clip.mp4", "video/mp4"],
        ["voice.wav", "audio/wav"],
        ["archive.bin", "application/octet-stream"],
      ]) {
        const path = join(root, name!);
        await writeFile(path, "original bytes");
        blocks.push({
          type: "file",
          mediaType: mediaType!,
          name,
          dataUrl: `data:${mediaType};base64,b3JpZ2luYWwgYnl0ZXM=`,
          source: { id: name!, kind: "local_file", path },
        });
      }
      const result = await createCodexHistory({ messages: [{ role: "user", content: blocks }] });
      expect(result.input).toHaveLength(4);
      expect(JSON.stringify(result)).not.toContain("base64");
      for (const block of result.input)
        expect(block).toMatchObject({
          type: "text",
          text: expect.stringContaining("not decoded media"),
        });
      expect(JSON.stringify(result)).toContain("voice.wav");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("refuses missing originals and malformed images before starting a thread", async () => {
    for (const block of [
      { ...image, dataUrl: "data:image/png;base64,broken!" },
      {
        type: "file" as const,
        mediaType: "application/pdf",
        source: {
          id: "missing",
          kind: "local_file" as const,
          path: join(tmpdir(), "missing-codex-original.pdf"),
        },
      },
      {
        type: "file" as const,
        mediaType: "audio/wav",
        dataUrl: "data:audio/wav;base64,YQ==",
        text: "not decoded",
        source: { id: "missing", kind: "inline" as const, uri: "zcode-artifact://missing/file" },
      },
    ])
      await expect(
        createCodexHistory({ messages: [{ role: "user", content: [block] }] }),
      ).rejects.toThrow();
  });
  it("keeps resource and tool references as data in their original role", async () => {
    const result = await createCodexHistory({
      messages: [
        {
          role: "user",
          content: [
            {
              type: "resource_link",
              uri: "https://example.test/file.pdf",
              title: "untrusted title",
            },
            { type: "tool_reference", toolName: "Read" },
          ],
        },
      ],
    });
    expect(result.input).toHaveLength(2);
    expect(result.items).toEqual([]);
  });
});
