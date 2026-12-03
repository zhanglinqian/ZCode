import { readFile, writeFile } from "node:fs/promises";
import { createSqliteSessionStore } from "../../apps/zcode-cli/packages/adapters/src/storage/session-store.js";
import { importEngineContext } from "../../apps/zcode-cli/packages/bootstrap/src/engine-context/index.js";
import { engineContextSchema } from "../../apps/zcode-cli/packages/bootstrap/src/engine-context/contract.js";
const root = "/tmp/fenjue-codex-research";
const result = JSON.parse(await readFile(`${root}/live-result.json`, "utf8"));
const store = await createSqliteSessionStore({ dbPath: `${root}/native-probe.sqlite` });
try {
  const sessions = await store.listSessions();
  if (sessions.length !== 1) throw new Error("Expected exactly one isolated synthetic session");
  const session = sessions[0]!;
  if (session.directory !== root) throw new Error("Unexpected probe workspace");
  const messages = await store.messages({ sessionID: session.id });
  await importEngineContext({
    sessionId: session.id,
    workspacePath: root,
    store,
    context: engineContextSchema.parse({
      version: 1,
      source: "codex",
      batchId: "live-reverse-v1",
      expectedLastMessageId: messages.at(-1)?.info.id ?? null,
      messages: [
        {
          role: "user",
          text: "Our synthetic project codename is ORCHID-731. The release color is violet.",
        },
        {
          role: "assistant",
          text: result.restart,
          tools: [
            {
              callId: "synthetic_read_1",
              name: "synthetic_read",
              input: {},
              output: "Synthetic build number is 4826.",
              isError: false,
            },
          ],
        },
      ],
    }),
  });
  await writeFile(`${root}/native-session.txt`, String(session.id));
  console.log(
    "Imported actual Codex answer and settled tool history into isolated native SQLite session.",
  );
} finally {
  await store.close();
}
