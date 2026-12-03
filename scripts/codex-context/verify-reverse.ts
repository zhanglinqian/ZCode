import { readFile, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { createSqliteSessionStore } from "../../apps/zcode-cli/packages/adapters/src/storage/session-store.js";
import {
  createProjectId,
  createSessionId,
} from "../../apps/zcode-cli/packages/contracts/src/index.js";
import { MessageHistoryImpl } from "../../apps/zcode-cli/packages/core/src/agent/message-history.js";
import { hydrateMessageHistoryFromSession } from "../../apps/zcode-cli/packages/core/src/agent/session-history-hydrator.js";
import { buildProviderRequestMessages } from "../../apps/zcode-cli/packages/core/src/runtime/helpers/provider-request-messages.js";
import { importEngineContext } from "../../apps/zcode-cli/packages/bootstrap/src/engine-context/index.js";
import { engineContextSchema } from "../../apps/zcode-cli/packages/bootstrap/src/engine-context/contract.js";
const root = "/tmp/fenjue-codex-research";
const actual = JSON.parse(await readFile(`${root}/live-result.json`, "utf8"));
const store = await createSqliteSessionStore({ dbPath: ":memory:" });
try {
  const sessionId = createSessionId("reverse-probe");
  await store.createSession({
    id: sessionId,
    projectID: createProjectId("reverse-probe"),
    slug: "probe",
    directory: root,
    title: "synthetic probe",
    version: "test",
  });
  const context = engineContextSchema.parse({
    version: 1,
    source: "codex",
    batchId: "reverse",
    expectedLastMessageId: null,
    messages: [
      { role: "user", text: "Our project codename is ORCHID-731. Release color is violet." },
      {
        role: "assistant",
        text: actual.restart,
        tools: [
          {
            callId: "probe_call_1",
            name: "synthetic_read",
            input: {},
            output: "Synthetic build number is 4826.",
            isError: false,
          },
        ],
      },
    ],
  });
  await importEngineContext({ sessionId, workspacePath: root, store, context });
  await importEngineContext({ sessionId, workspacePath: root, store, context });
  const messages = await store.messages({ sessionID: sessionId });
  assert.equal(messages.length, 2);
  const history = new MessageHistoryImpl();
  history.init("Synthetic context verification.");
  const hydration = await hydrateMessageHistoryFromSession({ history, messages });
  const projection = buildProviderRequestMessages({ entries: history.toRuntimeEntries() });
  assert.equal(hydration.interruptedToolCount, 0);
  for (const fact of ["ORCHID-731", "violet", "4826"])
    assert.ok(JSON.stringify(projection.messages).includes(fact));
  const tool = projection.messages.find((m) => m.role === "tool");
  assert.ok(tool?.toolCallId);
  assert.ok(
    projection.messages.some(
      (m) => m.role === "assistant" && m.toolCalls?.some((c) => c.id === tool.toolCallId),
    ),
  );
  await writeFile(
    `${root}/reverse-result.json`,
    JSON.stringify(
      { hydration, messages: projection.messages, publicImportSupported: true },
      null,
      2,
    ),
  );
  console.log(
    "PASS: structured import -> SQLite -> cold hydration -> provider request, idempotent retry, historical tools not executed.",
  );
} finally {
  await store.close();
}
