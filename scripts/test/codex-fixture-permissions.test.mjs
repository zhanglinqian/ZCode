import { test } from "node:test";
import assert from "node:assert/strict";
import { isFixtureHashRead } from "../codex-context/fixture-read-permission.mjs";
const command = "Get-FileHash -Algorithm SHA256 -LiteralPath 'E:\\fixture\\report.pdf'";
const argv = ["c:\\program files\\powershell\\7\\pwsh.exe", "-Command", command];
const display = argv.map((value) => (/\s|"/.test(value) ? JSON.stringify(value) : value)).join(" ");
const request = {
  toolName: "CodexCommandExecution",
  input: { command: display, proposedExecpolicyAmendment: argv, commandActions: [{ command }] },
};
test("accepts the exact read-only fixture command", () => {
  assert.equal(isFixtureHashRead(request, command), true);
  assert.equal(
    isFixtureHashRead({ toolName: request.toolName, input: { command } }, command),
    true,
  );
});
test("rejects extra commands, misleading metadata and unsupported shells", () => {
  for (const input of [
    { ...request.input, command: display + "; Remove-Item E:\\fixture" },
    { ...request.input, proposedExecpolicyAmendment: ["cmd.exe", "/c", command] },
    { ...request.input, commandActions: [{ command }, { command: "Remove-Item" }] },
    { ...request.input, commandActions: [{ command: "another file" }] },
    { command: [argv[0], "-EncodedCommand", command] },
  ])
    assert.equal(isFixtureHashRead({ toolName: request.toolName, input }, command), false);
  assert.equal(isFixtureHashRead({ ...request, toolName: "CodexFileChange" }, command), false);
});

test("rejects a caller-provided command outside Get-FileHash", () => {
  assert.equal(
    isFixtureHashRead(
      { toolName: "CodexCommandExecution", input: { command: "Remove-Item E:\\fixture" } },
      "Remove-Item E:\\fixture",
    ),
    false,
  );
});
