import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CoreErrorType,
  createSessionId,
  type ModelInputMessage,
  type ModelMessageContentBlock,
} from "@zcode/contracts";
import { createNodeToolArtifactStore } from "@zcode/adapters";
import { projectCodexToolOutput } from "../src/codex-engine/output.js";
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
  it("classifies an unavailable attachment original as deterministic and non-retryable", async () => {
    await expect(
      createCodexHistory({
        messages: [
          {
            role: "user",
            content: [
              {
                type: "file",
                mediaType: "application/pdf",
                dataUrl: "data:application/pdf;base64,YQ==",
                source: { id: "missing", kind: "inline", uri: "zcode-artifact://missing/file" },
              },
            ],
          },
        ],
      }),
    ).rejects.toMatchObject({
      type: CoreErrorType.ModelError,
      retryable: false,
      context: { reason: "attachment_original_unavailable" },
    });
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

describe("Codex large tool history", () => {
  it("keeps full originals readable while bounding tool output and historical arguments", async () => {
    const directory = await mkdtemp(join(tmpdir(), "codex-large-history-"));
    try {
      const output = "HEAD\n" + "日志😀".repeat(100_000) + "\nTAIL";
      const messages: ModelInputMessage[] = [
        { role: "user", content: "read old log" },
        {
          role: "assistant",
          content: "",
          toolCalls: [
            {
              id: "large",
              name: "CodexCommandExecution",
              input: { command: "lint", aggregatedOutput: output },
            },
          ],
        },
        { role: "tool", toolCallId: "large", content: output },
        { role: "user", content: "continue" },
      ];
      const original = structuredClone(messages);
      const result = await createCodexHistory(
        { messages },
        {
          sessionId: createSessionId("synthetic"),
          artifactStore: createNodeToolArtifactStore({ rootDir: directory }),
        },
      );
      expect(messages).toEqual(original);
      const projected = JSON.stringify(result);
      expect(projected.length).toBeLessThan(6000);
      expect(projected).toContain("HEAD");
      expect(projected).toContain("TAIL");
      const tool = result.items.find((item) => item.type === "function_call_output")!;
      const text = (tool.output as { text: string }[])[0]!.text;
      const path = text.match(/Full output saved to: (.+)/)![1]!;
      expect(await readFile(path, "utf8")).toBe(output);
      expect(
        await createCodexHistory({ messages }, { sessionId: createSessionId("synthetic") }),
      ).toEqual(await createCodexHistory({ messages }));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

it("keeps full output when artifact persistence fails or returns no readable path", async () => {
  const output = "原文".repeat(20000);
  for (const writeToolResultArtifact of [
    async () => {
      throw new Error("disk unavailable");
    },
    async () => ({ uri: "zcode-artifact://unreadable" }),
  ]) {
    expect(
      await projectCodexToolOutput(output, "CodexTool", {
        sessionId: createSessionId("synthetic"),
        artifactStore: { writeToolResultArtifact } as never,
      }),
    ).toBe(output);
  }
  const controller = new AbortController();
  controller.abort();
  await expect(
    projectCodexToolOutput(
      output,
      "CodexTool",
      {
        sessionId: createSessionId("synthetic"),
        artifactStore: {
          writeToolResultArtifact: async () => {
            throw new Error("must not write");
          },
        } as never,
      },
      controller.signal,
    ),
  ).rejects.toThrow();
});
