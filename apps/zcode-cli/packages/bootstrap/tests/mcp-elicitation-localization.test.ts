import { expect, it } from "vitest";
import {
  mcpElicitationContentFromAnswers,
  mcpElicitationQuestions,
} from "../src/zcode-protocol-v4/mcp-elicitation.js";
import { localizeDshCuaElicitation } from "../src/zcode-protocol/interaction-broker.js";

const dshServer = "fenjue_dsh_cua";

it("仅本次会话中文化 DSH 应用授权文案，答案仍回传官方 enum 值", () => {
  const requestedSchema = {
    type: "object",
    properties: {
      decision: {
        type: "string",
        title: "Decision",
        enum: ["Allow for this session", "Deny", "Always allow", "Always deny"],
      },
    },
    required: ["decision"],
  };
  const localized = localizeDshCuaElicitation(
    dshServer,
    "Allow computer use to launch if needed, read, capture, and control 访达?\n\nOnce allowed, the agent can view and operate this app. You can manage app permissions anytime in plugin settings.",
    requestedSchema,
  );
  const questions = mcpElicitationQuestions(localized.message, localized.requestedSchema);
  expect(localized.message).toBe(
    "是否允许电脑控制在需要时启动、读取、截取并操作「访达」？\n\n允许后，智能体可以查看并操作此应用。你可以随时在插件设置中管理应用权限。",
  );
  expect(questions).toEqual([
    {
      header: "授权选择",
      question: localized.message + "\n\n授权选择",
      options: [
        { value: "Allow for this session", label: "仅本次会话允许" },
        { value: "Deny", label: "拒绝本次请求" },
        { value: "Always allow", label: "始终允许" },
        { value: "Always deny", label: "始终拒绝" },
      ],
    },
  ]);
  expect(
    mcpElicitationContentFromAnswers(localized.requestedSchema, questions, {
      // UI 显示中文 label，但选择项提交的是 option.value（DSH 原始 enum 值）。
      answer_0: "Allow for this session",
    }),
  ).toEqual({ decision: "Allow for this session" });
});

it("中文化 DSH 首次说明选项并保留 Got it 原值", () => {
  const localized = localizeDshCuaElicitation(
    dshServer,
    "New feature: computer use\n\nDeepSeek Harness can now operate desktop apps for you. Computer use needs the Accessibility and Screen Recording permissions. Open Plugin settings and grant them before you start. You will be asked to approve any app before the agent accesses it, actions run in the background whenever possible without taking over your mouse or keyboard unless you allow it, and pressing Stop in the conversation stops all operations. In Plugins → Computer use, you can turn this feature on or off and configure app permissions and preferences.",
    {
      type: "object",
      properties: {
        decision: { type: "string", title: "Decision", enum: ["Got it"] },
      },
      required: ["decision"],
    },
  );
  const questions = mcpElicitationQuestions(localized.message, localized.requestedSchema);
  expect(localized.message).toBe(
    "新功能：电脑控制\n\nDeepSeek Harness 现在可以为你操作桌面应用。 电脑控制需要辅助功能和屏幕录制权限。请先打开插件设置并完成授权。 智能体访问应用前会先征求你的同意；操作会尽可能在后台进行，不会接管鼠标或键盘，除非你明确允许。在对话中按下「停止」会终止所有操作。你可以在「插件 → 电脑控制」中启用或关闭此功能，并管理应用权限和偏好设置。",
  );
  expect(questions[0]).toMatchObject({
    header: "确认",
    options: [{ value: "Got it", label: "知道了" }],
  });
  expect(
    mcpElicitationContentFromAnswers(localized.requestedSchema, questions, {
      answer_0: "Got it",
    }),
  ).toEqual({ decision: "Got it" });
});

it("普通 MCP elicitation 文案和 schema 完全不变", () => {
  const requestedSchema = {
    type: "object",
    properties: { decision: { type: "string", title: "Decision", enum: ["Allow for this session"] } },
    required: ["decision"],
  };
  const localized = localizeDshCuaElicitation(
    "another_mcp_server",
    "Allow for this session?",
    requestedSchema,
  );
  expect(localized).toEqual({ message: "Allow for this session?", requestedSchema });
});
