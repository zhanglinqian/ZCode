// /goal、/target 显式 slash 解析（packages/shared/src/zcode-protocol-v4/submission.ts）。
// clearGoal 是 v4 新增的删除目标命令；pause/show 仍为 unsupported。
import { describe, expect, it } from "vitest";
import { parseV4VisibleSlashCommand } from "../src/zcode-protocol-v4/submission.js";

describe("parseV4VisibleSlashCommand：goal 控制子命令", () => {
  it("/goal clear 与 /target clear 解析为 clearGoal（大小写不敏感）", () => {
    expect(parseV4VisibleSlashCommand("/goal clear")).toEqual({
      kind: "clearGoal",
      displayText: "/goal clear",
    });
    expect(parseV4VisibleSlashCommand("/target CLEAR")).toEqual({
      kind: "clearGoal",
      displayText: "/target CLEAR",
    });
    expect(parseV4VisibleSlashCommand("/Goal Clear")).toEqual({
      kind: "clearGoal",
      displayText: "/Goal Clear",
    });
  });

  it("/goal resume 仍是 resumeGoal；pause/show 仍是 unsupportedGoal", () => {
    expect(parseV4VisibleSlashCommand("/goal resume")?.kind).toBe("resumeGoal");
    expect(parseV4VisibleSlashCommand("/goal pause")).toEqual({
      kind: "unsupportedGoal",
      action: "pause",
      displayText: "/goal pause",
    });
    expect(parseV4VisibleSlashCommand("/goal show")).toEqual({
      kind: "unsupportedGoal",
      action: "show",
      displayText: "/goal show",
    });
  });

  it("/goal <目标> 仍是 sendGoalCommand；空参数是 emptyGoal", () => {
    expect(parseV4VisibleSlashCommand("/goal 排查问题")).toMatchObject({
      kind: "sendGoalCommand",
      objective: "排查问题",
    });
    expect(parseV4VisibleSlashCommand("/goal")?.kind).toBe("emptyGoal");
  });
});
