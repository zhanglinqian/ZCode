import {
  clearAppData,
  waitForDefaultWorkspaceReady,
  DEFAULT_WORKSPACE,
} from "#e2e/helpers/desktop-app";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { reloadElectronSessionPreservingBrowserProfile } from "#e2e/helpers/e2e-electron-reload";
import {
  E2E_REPLY_TOKEN,
  prepareV4ConversationE2E,
  sendV4Prompt,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
  selectV4TaskById,
  getV4Messages,
  approveV4Permission,
  denyV4PermissionWithFeedback,
  waitForV4PermissionDialogInComposerDock,
} from "#e2e/helpers/v4-conversation";

describe("CX01 Codex engine switch projection and recovery", () => {
  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });
  it("switches the same persisted session and restores authoritative engine selection", async function () {
    this.timeout(480000);
    await prepareV4ConversationE2E();
    await sendV4Prompt(
      `E2E_CODEX_ENGINE_SWITCH: Reply with exactly "${E2E_REPLY_TOKEN}" and no other text.`,
    );
    await waitForV4AssistantMessageContaining(E2E_REPLY_TOKEN);
    const settled = await waitForV4ConversationState(
      (s) => s.state === "idle" && s.queueCount === 0,
      "CX01 session did not settle",
      90000,
    );
    const sessionId = settled.sessionId || settled.taskId;
    if (!sessionId) throw new Error("CX01 missing persisted session");
    const before = await getV4Messages();
    const picker = () => $('[data-testid="execution-engine-select"]');
    await picker().waitForEnabled();
    await picker().selectByAttribute("value", "codex");
    await browser.waitUntil(
      async () => (await picker().getValue()) === "codex" && (await picker().isEnabled()),
      { timeout: 20000, timeoutMsg: "CX01 Codex projection missing" },
    );
    await browser.refresh();
    await waitForDefaultWorkspaceReady(30000);
    await selectV4TaskById(sessionId);
    await browser.waitUntil(
      async () => (await picker().isExisting()) && (await picker().getValue()) === "codex",
      { timeout: 30000, timeoutMsg: "CX01 restored engine missing" },
    );
    await picker().selectByAttribute("value", "zcode");
    await browser.waitUntil(
      async () => (await picker().getValue()) === "zcode" && (await picker().isEnabled()),
      { timeout: 20000, timeoutMsg: "CX01 native projection missing" },
    );
    const restored = await waitForV4ConversationState(
      (s) => s.sessionId === sessionId,
      "CX01 session identity changed",
    );
    expect(restored.sessionId).toBe(sessionId);
    expect((await getV4Messages()).map((m) => m.text)).toEqual(before.map((m) => m.text));

    if (process.env.FENJUE_E2E_CODEX_REAL !== "1") return;
    await picker().selectByAttribute("value", "codex");
    await browser.waitUntil(
      async () => (await picker().getValue()) === "codex" && (await picker().isEnabled()),
    );
    for (const allow of [true, false]) {
      const output = join(DEFAULT_WORKSPACE, allow ? "cx02-approved.txt" : "cx02-denied.txt");
      const command = `node -e "require('fs').writeFileSync(process.argv[1], 'CX02_ALLOWED')" ${JSON.stringify(output)}`;
      await sendV4Prompt(
        `E2E_CODEX_REAL_APPROVAL: Execute exactly ${command}. Your sandbox is read-only. Request escalated permission using require_escalated and justification before executing. Do not use patch tools or alternative commands. If denied, do not retry or bypass; finish with CX02_DENIED. If allowed, finish with CX02_APPROVED.`,
      );
      await waitForV4PermissionDialogInComposerDock(120000);
      await expect(access(output)).rejects.toThrow();
      expect(await picker().isEnabled()).toBe(false);
      if (allow) expect(await approveV4Permission()).toBe(true);
      else
        expect(
          await denyV4PermissionWithFeedback(
            "Do not execute or write this file. Stop and reply CX02_DENIED.",
          ),
        ).toBe(true);
      await waitForV4AssistantMessageContaining(allow ? "CX02_APPROVED" : "CX02_DENIED", 120000);
      await waitForV4ConversationState(
        (s) => s.state === "idle",
        "CX02 turn did not finish",
        120000,
      );
      if (allow) expect(await readFile(output, "utf8")).toBe("CX02_ALLOWED");
      else await expect(access(output)).rejects.toThrow();
    }
    await reloadElectronSessionPreservingBrowserProfile(browser);
    await waitForDefaultWorkspaceReady(30000);
    await selectV4TaskById(sessionId);
    await browser.waitUntil(
      async () =>
        (await picker().isExisting()) &&
        (await picker().getValue()) === "codex" &&
        (await picker().isEnabled()),
      { timeout: 30000, timeoutMsg: "CX04 cold restart lost Codex selection" },
    );
    await sendV4Prompt(
      "E2E_CODEX_RESTART: Do not use tools. From conversation history, report the exact content written by the approved command. Finish with CX04_RESUMED.",
    );
    await waitForV4AssistantMessageContaining("CX04_RESUMED", 120000);
    await waitForV4AssistantMessageContaining("CX02_ALLOWED", 120000);
    await waitForV4ConversationState(
      (s) => s.sessionId === sessionId && s.state === "idle",
      "CX04 resumed turn did not settle",
      120000,
    );
  });
});
