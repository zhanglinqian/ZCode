import { describe, expect, it } from "vitest";
import {
  buildToolOutput,
  buildUserInputRow,
} from "../src/zcode-protocol-v4/projection-rows.js";
import { PROTOCOL_V4_LIMITS } from "@zcode/shared/zcode-protocol-v4";
import { toolCallRowSchema } from "@zcode/shared/zcode-protocol-v4";

describe("conversation material projection", () => {
  it.each(["", "weather?"])("keeps model-only bot instructions out of visible body %j", (text) => {
    const source = { botId: "bot", chatId: "chat", provider: "feishu" as const };
    const row = buildUserInputRow(
      { rowId: 1, turnId: "turn", createdAt: 1, createdAtSeq: 1 },
      {
        input: "expanded model material",
        intent: { kind: "sendText", text, botGroupSource: source },
      },
    );
    expect(row.text).toBe(text);
    expect(row.botGroupSource).toEqual(source);
    expect(row.conversationQuotes).toBeUndefined();
  });
});

// 会话导出 Markdown（documents/方案设计/会话导出Markdown方案.md §4 1d）：
// 行上的 output.truncated 是导出器判断「是否被截、原件在哪」的唯一依据。
describe("tool output projection", () => {
  const headBytes = PROTOCOL_V4_LIMITS.toolOutputFinalHeadBytes;
  const tailBytes = PROTOCOL_V4_LIMITS.toolOutputFinalTailBytes;
  const bigText = `a`.repeat(headBytes + tailBytes + 1000);

  /** 让产出的 output 过一遍协议镜像 schema：行要能被桌面端原样读回。 */
  function roundTrip(output: ReturnType<typeof buildToolOutput>) {
    const parsed = toolCallRowSchema.safeParse({
      rowId: 1,
      turnId: "t1",
      createdAt: 1,
      createdAtSeq: 1,
      kind: "toolCall",
      toolCallId: "call-1",
      toolName: "Bash",
      status: "success",
      inputText: "{}",
      output,
    });
    return parsed.success ? parsed.data.output : undefined;
  }

  it("does not attach a truncation node to a complete output", () => {
    const output = buildToolOutput({ success: true, content: "hello" }, "call-1");
    expect(output).toEqual({ text: "hello" });
    expect(output).not.toHaveProperty("truncated");
  });

  it("keeps the head+tail cut for oversized output without upstream facts", () => {
    // 既有行为：没有上游截断事实时，仍按 64 KiB 判据裁剪并带占位 ref。
    const output = buildToolOutput({ success: true, content: bigText }, "call-1");
    expect(output.truncated).toEqual({
      totalBytes: Buffer.byteLength(bigText, "utf8"),
      ref: "tool-output/call-1",
    });
    expect(output.text).toContain("…");
  });

  it("reports truncation even when the upstream preview is below 64 KiB", () => {
    // 修复原因：执行器层 resultBudget 截断后 content 可能只有 30 KB，旧判据（按字节数）
    // 根本不产出 truncated，导出器无从得知这件工具输出被截过。
    const output = buildToolOutput(
      {
        success: true,
        content: "preview",
        truncated: true,
        originalBytes: 5_000_000,
        budgetStrategy: "artifact",
        artifactPath: "/data/cli/artifacts/s1/call-1-tool-result-a1.txt",
        artifactUri: "zcode-artifact://s1/tool-result-a1",
      },
      "call-1",
    );
    expect(output.text).toBe("preview");
    expect(output.truncated).toEqual({
      totalBytes: 5_000_000,
      ref: "tool-output/call-1",
      artifactUri: "zcode-artifact://s1/tool-result-a1",
      budgetStrategy: "artifact",
    });
  });

  it("marks a truncated output whose original was discarded as unrecoverable", () => {
    // truncate 策略：原件在执行时即丢弃。必须带 budgetStrategy 让导出器如实标注，
    // 而不是留一个看似可取回的节点。
    const output = buildToolOutput(
      {
        success: true,
        content: "preview",
        truncated: true,
        originalBytes: 900_000,
        returnedBytes: 100_000,
        budgetStrategy: "truncate",
      },
      "call-1",
    );
    expect(output.truncated).toEqual({
      totalBytes: 900_000,
      ref: "tool-output/call-1",
      budgetStrategy: "truncate",
    });
    expect(output.truncated).not.toHaveProperty("artifactUri");
  });

  it("never invents a locator from artifactPath", () => {
    // artifactPath 的回落值可能来自工具输出对象而与 store 无关，有它不代表原件可读。
    const output = buildToolOutput(
      {
        success: true,
        content: "preview",
        truncated: true,
        originalBytes: 900_000,
        artifactPath: "/tmp/not-in-the-store.txt",
      },
      "call-1",
    );
    expect(output.truncated).not.toHaveProperty("artifactUri");
  });

  it("produces a row the desktop mirror schema reads back intact", () => {
    const output = buildToolOutput(
      {
        success: true,
        content: "preview",
        truncated: true,
        originalBytes: 5_000_000,
        budgetStrategy: "artifact",
        artifactUri: "zcode-artifact://s1/tool-result-a1",
      },
      "call-1",
    );
    expect(roundTrip(output)).toEqual(output);
  });
});
