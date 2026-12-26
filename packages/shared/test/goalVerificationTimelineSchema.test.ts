import { describe, expect, it } from "vitest";
import { zcodeTimelinePartSchema } from "../src/zcode-protocol-legacy-types.js";

// 回归：automation-e82973d9（每4小时巡检 gitea 的定时任务）派发重放绑定会话历史时，
// goal_verification 时间线部件的 verification 带 blockedBy:"user"（目标校验被用户阻塞），
// 读取侧 strict schema 缺少该字段报 unrecognized_keys，任务 failed_to_dispatch。
// 这里固化会话库里的真实落库形状，防止读取侧与写入侧（zcodeSessionGoalVerificationSchema）再漂移。
const persistedPart = {
  type: "timeline",
  timelineType: "goal_verification",
  display: "separator",
  status: "completed",
  targetId: "target_mxkp58pl_1c16b395-33f0-4d8c-92d8-61fc25e27d58",
  verificationId: "107961d8-d937-46",
  goalIteration: 1,
  verification: {
    passed: false,
    reason: "Unlock the paired device before verification.",
    blockedBy: "user",
  },
  time: { start: 1797096985748, end: 1797096986662 },
  partId: "part_blockedby-regression",
  sessionId: "sess_blockedby-regression",
  messageId: "msg_blockedby-regression",
};

describe("goal_verification 时间线部件读取侧 schema", () => {
  it("接受写入侧带 blockedBy 的校验结果（真实落库形状）", () => {
    const parsed = zcodeTimelinePartSchema.parse(persistedPart);
    expect(parsed).toMatchObject({
      timelineType: "goal_verification",
      verification: { passed: false, blockedBy: "user" },
    });
  });

  it("blockedBy 只接受 user / external", () => {
    expect(() =>
      zcodeTimelinePartSchema.parse({
        ...persistedPart,
        verification: { ...persistedPart.verification, blockedBy: "system" },
      }),
    ).toThrow();
  });
});
