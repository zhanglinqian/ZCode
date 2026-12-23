import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanups.length) await cleanups.pop()!();
});

async function fakeCodexSource(payload: unknown) {
  const dir = await mkdtemp(join(tmpdir(), "codex-quota-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, "codex");
  const source = `#!${process.execPath}
const readline = require("node:readline");
const payload = ${JSON.stringify(payload)};
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  if (msg.method === "account/rateLimits/read") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: payload }) + "\\n");
  if (msg.method === "account/rateLimitResetCredit/consume") {
    const params = msg.params ?? {};
    if (params.idempotencyKey !== "key-1") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { message: "bad key" } }) + "\\n");
    else process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome: params.creditId === "credit-1" ? "reset" : "noCredit" } }) + "\\n");
  }
});
`;
  await writeFile(executable, source);
  await chmod(executable, 0o755);
  return { dir, executable };
}

it("Codex 额度窗口归一化为百分比与毫秒重置时间", async () => {
  const { dir, executable } = await fakeCodexSource({
    rateLimits: {
      planType: "pro",
      primary: { usedPercent: 25.5, windowDurationMins: 300, resetsAt: 1798322482 },
      secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1798500000 },
      credits: { hasCredits: true, unlimited: false, balance: "12.50" },
    },
    rateLimitResetCredits: {
      availableCount: 2,
      credits: [
        {
          id: "credit-1",
          resetType: "codexRateLimits",
          status: "available",
          grantedAt: 1798300000,
          expiresAt: 1798400000,
          title: "Reset",
          description: "One reset",
        },
        {
          id: "credit-2",
          resetType: "unknown",
          status: "redeeming",
          grantedAt: 1798300001,
          expiresAt: null,
          title: null,
          description: null,
        },
      ],
    },
  });
  vi.stubEnv("ZCODE_DATA_BASE_DIR", dir);
  vi.stubEnv("ZCODE_CODEX_BIN", executable);
  vi.stubEnv("ZCODE_CODEX_LICENSE_PATH", "");
  vi.stubEnv("ZCODE_CODEX_BUNDLE_ROOT", "");
  const { readCodexQuota } = await import("../src/codex-engine/quota.js");
  const result = await readCodexQuota();
  expect(result).toMatchObject({
    kind: "quota",
    plan: "pro",
    windows: [
      { key: "primary", usedPercent: 25.5, windowMinutes: 300, resetsAt: 1798322482000 },
      { key: "secondary", usedPercent: 60, windowMinutes: 10080, resetsAt: 1798500000000 },
    ],
    credits: { hasCredits: true, unlimited: false, balance: "12.50" },
    resetCredits: {
      availableCount: 2,
      credits: [
        {
          id: "credit-1",
          resetType: "codexRateLimits",
          status: "available",
          grantedAt: 1798300000000,
          expiresAt: 1798400000000,
          title: "Reset",
          description: "One reset",
        },
        {
          id: "credit-2",
          resetType: "unknown",
          status: "redeeming",
          grantedAt: 1798300001000,
          expiresAt: null,
          title: null,
          description: null,
        },
      ],
    },
  });
});

it("Codex 无额度窗口时不伪造零额度", async () => {
  const { dir, executable } = await fakeCodexSource({ rateLimits: null });
  vi.stubEnv("ZCODE_DATA_BASE_DIR", dir);
  vi.stubEnv("ZCODE_CODEX_BIN", executable);
  vi.stubEnv("ZCODE_CODEX_LICENSE_PATH", "");
  vi.stubEnv("ZCODE_CODEX_BUNDLE_ROOT", "");
  const { readCodexQuota } = await import("../src/codex-engine/quota.js");
  expect(await readCodexQuota()).toEqual({ kind: "error", reason: "quotaUnavailable" });
});

it("DSH 余额用 DEEPSEEK_API_KEY 查询官方接口并按币种解析", async () => {
  const seen: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization);
    if (req.url !== "/user/balance") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        is_available: true,
        balance_infos: [
          {
            currency: "CNY",
            total_balance: "110.00",
            granted_balance: "10.00",
            topped_up_balance: "100.00",
          },
          { currency: "USD", total_balance: 6.78, granted_balance: "0", topped_up_balance: "6.78" },
        ],
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No local port");
  vi.stubEnv("DEEPSEEK_API_KEY", "local-test-key");
  vi.stubEnv("DEEPSEEK_BASE_URL", `http://127.0.0.1:${address.port}`);
  const { readDshQuota } = await import("../src/codex-engine/quota.js");
  const result = await readDshQuota();
  expect(result).toMatchObject({
    kind: "dshQuota",
    available: true,
    balances: [
      { currency: "CNY", totalBalance: 110, grantedBalance: 10, toppedUpBalance: 100 },
      { currency: "USD", totalBalance: 6.78, grantedBalance: 0, toppedUpBalance: 6.78 },
    ],
  });
  expect(seen).toEqual(["Bearer local-test-key"]);
});

it("DSH 未配置 Key 或接口失败时明确返回不可用", async () => {
  const { readDshQuota } = await import("../src/codex-engine/quota.js");
  vi.stubEnv("DEEPSEEK_API_KEY", "");
  expect(await readDshQuota()).toEqual({ kind: "error", reason: "quotaUnavailable" });

  const server = createServer((_, res) => {
    res.writeHead(401).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No local port");
  vi.stubEnv("DEEPSEEK_API_KEY", "bad-key");
  vi.stubEnv("DEEPSEEK_BASE_URL", `http://127.0.0.1:${address.port}`);
  expect(await readDshQuota()).toEqual({ kind: "error", reason: "quotaFailed" });
});

it("消费重置卡转发 creditId 与 idempotencyKey 并映射结果", async () => {
  const { dir, executable } = await fakeCodexSource({ rateLimits: null });
  vi.stubEnv("ZCODE_DATA_BASE_DIR", dir);
  vi.stubEnv("ZCODE_CODEX_BIN", executable);
  vi.stubEnv("ZCODE_CODEX_LICENSE_PATH", "");
  vi.stubEnv("ZCODE_CODEX_BUNDLE_ROOT", "");
  const { consumeResetCredit } = await import("../src/codex-engine/quota.js");
  expect(await consumeResetCredit({ idempotencyKey: "key-1", creditId: "credit-1" })).toEqual({
    kind: "resetCredit",
    outcome: "reset",
  });
  expect(await consumeResetCredit({ idempotencyKey: "key-1", creditId: null })).toEqual({
    kind: "resetCredit",
    outcome: "noCredit",
  });
  expect(await consumeResetCredit({ idempotencyKey: "bad-key" })).toEqual({
    kind: "error",
    reason: "quotaConsumeFailed",
  });
});
