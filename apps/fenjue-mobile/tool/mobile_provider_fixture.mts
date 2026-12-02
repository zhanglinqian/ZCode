// 手机E2E只替换模型上游，Host、CLI、配对与RPC保持真实产品路径。
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { resolve, join } from "node:path";
import { startUpstreamReplayServer } from "../../../packages/desktop/test/e2e/helpers/upstream-replay-server.ts";
import {
  seedPersonalProviderConfig,
  seedPersonalDefaultModelSelection,
} from "../../../packages/desktop/test/e2e/helpers/model-provider-restart-config.ts";

const root = resolve(process.env.FENJUE_E2E_ROOT ?? "/Volumes/data/.fenjue-mobile-build");
const config = `${root}/desktop-home/.zcode/v2/provider_config.json`;
const original = await readFile(config);
await mkdir(`${root}/provider`, { recursive: true });
const fixture = `${root}/provider/mobile.json`;
const output = join(root, "provider", "approved.txt");
await rm(output, { force: true });
await writeFile(
  fixture,
  JSON.stringify({
    version: 1,
    fixtures: [
      {
        id: "mobile-reconcile",
        match: {
          method: "POST",
          lastUserMessageIncludes: ["E2E_FENJUE_MOBILE_RECONCILE"],
          bodyExcludes: ["Generate a concise title"],
        },
        response: { statusCode: 200, text: { text: "E2E_FENJUE_MOBILE_RECONCILED" } },
      },
      {
        id: "mobile-title",
        match: {
          method: "POST",
          bodyIncludes: ["Generate a concise title", "E2E_FENJUE_MOBILE"],
        },
        response: { statusCode: 200, text: { text: '{"title":"Mobile E2E"}' } },
      },
      {
        id: "mobile-approval-final",
        match: {
          method: "POST",
          bodyIncludes: ["toolu_mobile_approval"],
          bodyExcludes: ["Generate a concise title"],
        },
        response: {
          statusCode: 200,
          text: { text: "E2E_FENJUE_MOBILE_APPROVED" },
        },
      },
      {
        id: "mobile-approval-tool",
        match: {
          method: "POST",
          lastUserMessageIncludes: ["E2E_FENJUE_MOBILE_APPROVAL"],
          bodyExcludes: ["toolu_mobile_approval", "Generate a concise title"],
        },
        response: {
          statusCode: 200,
          toolUse: {
            id: "toolu_mobile_approval",
            name: "Write",
            input: {
              file_path: output,
              content: "E2E_FENJUE_MOBILE_WRITTEN\n",
            },
          },
        },
      },
      {
        id: "mobile-send",
        metadata: {
          kind: "main",
          source: "synthetic",
          timingPolicy: "fast-text",
          syntheticReason: "Validate mobile remote input reaches real CLI and returns to Android",
        },
        match: {
          method: "POST",
          lastUserMessageIncludes: ["E2E_FENJUE_MOBILE_SEND"],
          bodyExcludes: ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"],
        },
        response: {
          statusCode: 200,
          text: {
            id: "mobile-reply",
            inputTokens: 80,
            outputTokens: 15,
            text: "E2E_FENJUE_MOBILE_REPLY",
          },
        },
      },
    ],
  }),
);
const server = await startUpstreamReplayServer({
  artifactPath: `${root}/provider/capture.json`,
  host: "127.0.0.1",
  port: 19327,
  fixturePaths: [
    // Windows的URL pathname含盘符前导斜线，必须按平台转换为真实文件路径。
    fileURLToPath(
      new URL("../../../packages/desktop/test/e2e/fixtures/upstream/common.json", import.meta.url),
    ),
    fixture,
  ],
});
const statusServer = createServer(async (request, response) => {
  if (request.url === "/send-status") {
    try {
      const capture = JSON.parse(await readFile(server.artifactPath, "utf8"));
      if (!Array.isArray(capture.records)) throw Error("Invalid fixture capture");
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          reconcileRequests: capture.records.filter(
            (record: any) => record.replay?.fixtureId === "mobile-reconcile",
          ).length,
        }),
      );
    } catch {
      response.writeHead(500).end();
    }
    return;
  }
  if (request.url !== "/approval-status") {
    response.writeHead(404).end();
    return;
  }
  let content: string | null = null;
  try {
    content = await readFile(output, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      response.writeHead(500).end();
      return;
    }
  }
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ exists: content !== null, content }));
});
await new Promise<void>((resolve, reject) => {
  statusServer.once("error", reject);
  statusServer.listen(19328, "127.0.0.1", resolve);
});
try {
  await seedPersonalProviderConfig(config, {
    id: "mobile-e2e",
    label: "Mobile E2E",
    apiFormat: "anthropic-messages",
    apiKey: "synthetic-no-remote-access",
    baseURL: server.baseUrl,
    models: [{ id: "mobile-model", contextWindow: 200000, maxOutputTokens: 4096 }],
  });
  await seedPersonalDefaultModelSelection(config, {
    providerId: "mobile-e2e",
    modelId: "mobile-model",
  });
  console.log("Mobile synthetic upstream ready at 127.0.0.1:19327 (isolated desktop only)");
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
} finally {
  await new Promise<void>((resolve, reject) =>
    statusServer.close((error) => (error ? reject(error) : resolve())),
  );
  await server.stop();
  await writeFile(config, original);
}
