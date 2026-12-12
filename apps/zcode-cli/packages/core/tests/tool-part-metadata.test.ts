import { describe, expect, it } from "vitest";
import type { ToolExecutionResult } from "../src/runtime/deps.js";
import { completedToolPartMetadata } from "../src/runtime/methods/tool-part-metadata.js";

// 工具正常返回、但结果是错误结果时，completed part 写 providerIsError，冷恢复据此还原 is_error
// （session-persistence.md「Completed tool metadata」）。判定与 live tool_result 的 is_error 相同。
function result(toolName: string, output: unknown): ToolExecutionResult {
  return {
    toolCallId: `call_${toolName}`,
    toolName,
    success: true,
    output,
    startedAt: new Date(0),
    completedAt: new Date(1),
  } as ToolExecutionResult;
}

describe("completed tool part metadata", () => {
  it.each([
    ["a failed Bash command", "Bash", { status: "failed", exitCode: 3, interrupted: false }],
    ["a Bash hard timeout", "Bash", { status: "timed_out", exitCode: 143, interrupted: false }],
    [
      "an interrupted Bash command",
      "Bash",
      { status: "completed", exitCode: 0, interrupted: true },
    ],
    ["an MCP result with isError", "mcp__demo__lookup", { isError: true, content: [] }],
  ])("marks %s as a provider error", (_name, toolName, output) => {
    expect(completedToolPartMetadata(result(toolName, output)).providerIsError).toBe(true);
  });

  it.each([
    ["a successful Bash command", "Bash", { status: "completed", exitCode: 0, interrupted: false }],
    [
      "grep without matches",
      "Bash",
      {
        status: "failed",
        exitCode: 1,
        interrupted: false,
        returnCodeInterpretation: "No matches found",
      },
    ],
    ["an MCP result without isError", "mcp__demo__lookup", { content: [] }],
    ["a plain text result", "Read", "1\tline"],
  ])("does not mark %s", (_name, toolName, output) => {
    expect(completedToolPartMetadata(result(toolName, output))).not.toHaveProperty(
      "providerIsError",
    );
  });
});

// 会话导出 Markdown（documents/方案设计/会话导出Markdown方案.md §2.2、§4 1b）：
// 原件定位键只有 store 写入成功才有。truncate 策略与落盘失败都没有 uri，此时不能伪造一个。
describe("completed tool part serialization metadata", () => {
  const serializationBase = {
    content: "preview",
    originalBytes: 5_000_000,
    returnedBytes: 30_000,
    truncated: true,
    budgetStrategy: "artifact" as const,
  };

  it("persists artifactUri when the store returned one", () => {
    const metadata = completedToolPartMetadata({
      ...result("Bash", "x"),
      serialization: {
        ...serializationBase,
        artifactPath: "/data/cli/artifacts/sess_1/call_Bash-tool-result-a1.txt",
        artifactUri: "zcode-artifact://sess_1/tool-result-a1",
      },
    });
    expect(metadata.serialization).toEqual({
      truncated: true,
      originalBytes: 5_000_000,
      returnedBytes: 30_000,
      budgetStrategy: "artifact",
      artifactPath: "/data/cli/artifacts/sess_1/call_Bash-tool-result-a1.txt",
      artifactUri: "zcode-artifact://sess_1/tool-result-a1",
    });
  });

  it("omits artifactUri when no store artifact was written", () => {
    // 截断发生了但原件没落盘：只有 artifactPath 可能来自工具输出对象，与 store 无关。
    const metadata = completedToolPartMetadata({
      ...result("Read", "x"),
      serialization: { ...serializationBase, budgetStrategy: "truncate" },
    });
    expect(metadata.serialization).not.toHaveProperty("artifactUri");
    expect(metadata.serialization).not.toHaveProperty("artifactPath");
  });
});
