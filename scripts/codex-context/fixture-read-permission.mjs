/** 独立探针只批准原样的合成文件哈希命令，不能借展示元数据授权另一条 shell 命令。 */
export function isFixtureHashRead(request, expectedCommand) {
  if (
    request.toolName !== "CodexCommandExecution" ||
    typeof expectedCommand !== "string" ||
    !/^Get-FileHash -Algorithm SHA256 -LiteralPath '(?:[^'\r\n]|'')*'(?:,'(?:[^'\r\n]|'')*')*$/u.test(
      expectedCommand,
    )
  )
    return false;
  const input = request.input;
  if (!input || typeof input !== "object") return false;
  if (input.command === expectedCommand) return true;
  const argv = Array.isArray(input.command) ? input.command : input.proposedExecpolicyAmendment;
  if (!Array.isArray(argv) || argv.length < 3 || argv.at(-1) !== expectedCommand) return false;
  if (!/(?:^|[\\/])(?:powershell|pwsh)(?:\.exe)?$/i.test(String(argv[0]))) return false;
  if (!argv.slice(1, -1).every((value) => ["-NoProfile", "-Command"].includes(value))) return false;
  if (argv.filter((value) => value === "-Command").length !== 1) return false;
  if (Array.isArray(input.command)) return true;
  if (input.commandActions?.length !== 1 || input.commandActions[0]?.command !== expectedCommand)
    return false;
  const display = argv
    .map((value) => (/\s|"/.test(value) ? JSON.stringify(value) : value))
    .join(" ");
  return input.command === display;
}
