import { expect, it, vi } from "vitest";
import { createCodexAccount } from "../src/codex-engine/account.js";

function fixture(url = "https://auth.openai.com/oauth/authorize?state=fixture") {
  let account: unknown = null;
  let complete!: (event: unknown) => void;
  const next = new Promise((resolve) => {
    complete = resolve;
  });
  const server = {
    close: vi.fn(async () => {}),
    send: vi.fn(),
    next: () => next,
    request: vi.fn(async (method: string) => {
      if (method === "account/read")
        return { account, requiresOpenaiAuth: true, userId: "private" };
      if (method === "account/login/start")
        return { type: "chatgpt", loginId: "one", authUrl: url };
      if (method === "account/login/cancel") return { status: "canceled" };
      if (method === "account/logout") account = null;
      return {};
    }),
  };
  const run = createCodexAccount(async () => server as never);
  return {
    run,
    server,
    complete: (planType: string) => {
      account = { type: "chatgpt", email: null, planType, accessToken: "private" };
      complete({ method: "account/login/completed", params: { loginId: "one", success: true } });
    },
  };
}
it("checks login identity and cancels only the active flow", async () => {
  const { run, server } = fixture();
  expect(await run({ action: "login" })).toMatchObject({ kind: "login" });
  expect(await run({ action: "cancelLogin", loginId: "old" })).toMatchObject({ kind: "error" });
  expect(await run({ action: "cancelLogin", loginId: "one" })).toMatchObject({ kind: "canceled" });
  expect(server.close).toHaveBeenCalled();
});
it("returns only account display fields and rechecks the plan and logout", async () => {
  const { run, complete } = fixture();
  await run({ action: "login" });
  complete("plus");
  await vi.waitFor(async () =>
    expect(await run({ action: "loginStatus", loginId: "one" })).toMatchObject({
      kind: "account",
      plan: "plus",
    }),
  );
  complete("pro");
  expect(await run({ action: "account" })).toEqual({
    kind: "account",
    auth: "chatgpt",
    plan: "pro",
  });
  expect(await run({ action: "logout" })).toEqual({ kind: "account", auth: "none" });
});
it("serializes concurrent account reads instead of rejecting one", async () => {
  const { run } = fixture();
  const [first, second] = await Promise.all([
    run({ action: "account" }),
    run({ action: "account" }),
  ]);
  expect(first).toEqual({ kind: "account", auth: "none" });
  expect(second).toEqual({ kind: "account", auth: "none" });
});
it("rejects an unexpected authorization origin", async () => {
  const { run, server } = fixture("https://example.org/oauth/authorize");
  expect(await run({ action: "login" })).toMatchObject({ kind: "error" });
  expect(server.close).toHaveBeenCalled();
});
