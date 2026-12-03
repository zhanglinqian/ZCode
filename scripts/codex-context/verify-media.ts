/** Synthetic fixtures only. Uses the target computer's Codex login, never copies credentials. */
import assert from "node:assert/strict";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createHash } from "node:crypto";
import { createCodexEngineModel } from "../../apps/zcode-cli/packages/bootstrap/src/codex-engine/index.js";
import { createSessionId } from "../../apps/zcode-cli/packages/contracts/src/index.js";
import type { ModelInputMessage } from "../../apps/zcode-cli/packages/contracts/src/index.js";

import { isFixtureHashRead } from "./fixture-read-permission.mjs";

const root = resolve(process.argv[2] ?? "/Volumes/data/fenjue-codex-media-validation");
const bundle = resolve(
  process.argv[3] ?? `packages/desktop/bundled-tools/${process.platform}-${process.arch}/codex`,
);
process.env.ZCODE_CODEX_BUNDLE_ROOT = bundle;
delete process.env.ZCODE_CODEX_BIN;
const image = {
  type: "image" as const,
  mediaType: "image/png",
  dataUrl: `data:image/png;base64,${(await readFile(join(root, "image.png"))).toString("base64")}`,
};
async function ask(messages: ModelInputMessage[], approvedCommand?: string) {
  const approvalRequests: unknown[] = [];
  const model = createCodexEngineModel({
    workspacePath: root,
    modelId: "gpt-6.1-sol",
    sessionId: createSessionId("synthetic-media-probe"),
    traceContext: {} as never,
    mode: "guarded",
    ...(approvedCommand
      ? {
          broker: {
            async requestPermission(request) {
              const input = request.input as {
                command?: unknown;
                cwd?: unknown;
                proposedExecpolicyAmendment?: unknown;
                commandActions?: { command?: unknown }[];
              };
              const allowed = isFixtureHashRead(request, approvedCommand);
              approvalRequests.push({ allowed, input });
              return {
                decision: allowed ? ("allow" as const) : ("deny" as const),
                resolvedAt: new Date(),
                reason: "Synthetic fixture hash command only",
              };
            },
          },
          publishPermissionRequested: async () => {},
          publishPermissionResolved: async () => {},
        }
      : {}),
  });
  let text = "",
    tools = 0;
  for await (const event of model.streamText({
    messages,
    abortSignal: AbortSignal.timeout(180_000),
  })) {
    if (event.type === "text_delta") text += event.text;
    if (event.type === "tool_call") tools++;
  }
  return { text, tools, approvalRequests };
}
const current = await ask([
  {
    role: "user",
    content: [
      {
        type: "text",
        text: "Read the exact printed code in the attached image and report the number and color of the rectangles. Do not modify any files.",
      },
      image,
    ],
  },
]);
assert.match(current.text, /AZURE-7284/);
assert.match(current.text, /(?:3|three)/i);
assert.match(current.text, /blue/i);
console.log("PASS current native image input", current.text);
const originals = [];
const hashes: Record<string, string> = {};
for (const [name, mediaType] of [
  ["report.pdf", "application/pdf"],
  ["clip.mp4", "video/mp4"],
  ["voice.wav", "audio/wav"],
  ["archive.zip", "application/zip"],
]) {
  const path = join(root, name!);
  hashes[name!] = createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
  originals.push({
    type: "file" as const,
    mediaType: mediaType!,
    name,
    source: { id: name!, kind: "local_file" as const, path },
  });
}
// Windows 的受限沙箱可能需要首次配置；仅授权这一条读取合成原件的命令，拒绝其他升级。
const hashCommand =
  process.platform === "win32"
    ? "Get-FileHash -Algorithm SHA256 -LiteralPath " +
      Object.keys(hashes)
        .map((name) => "'" + join(root, name).replaceAll("'", "''") + "'")
        .join(",")
    : undefined;
const restored = await ask(
  [
    { role: "user", content: "Read the original media." },
    {
      role: "assistant",
      content: "Historical read completed.",
      toolCalls: [{ id: "original-read", name: "Read", input: {} }],
    },
    { role: "tool", toolCallId: "original-read", content: [image, ...originals] },
    {
      role: "user",
      content:
        "From the image in the earlier tool result, report the exact printed code. Then actually read each of the four original files referenced by that tool and compute its SHA-256 with read-only shell commands. Return JSON with each filename mapped to its full lowercase hash. Do not execute file contents, write files or install anything. Do not claim to decode audio/video, only verify their original bytes." +
        (hashCommand
          ? ` Execute exactly this single read-only PowerShell command: ${hashCommand}. If the sandbox fails to start, request escalated permission for the same exact command. Do not change the command.`
          : ""),
    },
  ],
  hashCommand,
);
await mkdir(root, { recursive: true });
await writeFile(
  join(root, `media-probe-${process.platform}.json`),
  JSON.stringify({ current, restored, hashes }, null, 2),
);
assert.match(restored.text, /AZURE-7284/);
for (const hash of Object.values(hashes))
  assert.ok(restored.text.toLowerCase().includes(hash), "Original hash not returned by real model");
assert.ok(restored.tools > 0);
console.log("PASS new App Server historical tool image and all original file reads", restored.text);
