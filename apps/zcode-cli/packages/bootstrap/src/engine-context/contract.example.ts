import { engineContextSchema } from "./contract.js";
export const importedContextExample = engineContextSchema.parse({
  version: 1,
  source: "codex",
  batchId: "example",
  expectedLastMessageId: null,
  messages: [{ role: "user", text: "Continue the task.", tools: [] }],
});
