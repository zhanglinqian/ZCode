import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const outputOptions = { encoding: "utf8", maxBuffer: 1024 * 1024, windowsHide: true } as const;
// 除当前用户外只允许 SYSTEM 与本机 Administrators：这两者在本机已等价于该用户的管理权限，不扩大攻击面。
const ALLOWED_SYSTEM_SIDS: readonly string[] = ["S-1-5-18", "S-1-5-32-544"];

// 目录路径经环境变量传入而不是拼进命令字符串，避免路径里的引号/`$` 改变 PowerShell 语义。
// 账户一律输出 SecurityIdentifier.Value 而不是 localized 名称：Get-Acl 的 IdentityReference
// 是 NTAccount（如 BUILTIN\Users），在非英文系统上名称会本地化，SID 才是稳定标识。
const READ_ACL_COMMAND =
  "$ErrorActionPreference = 'Stop'; " +
  "$acl = Get-Acl -LiteralPath $env:FENJUE_ACL_DIRECTORY; " +
  "$descriptor = [System.Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0); " +
  "$rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]); " +
  "if ($null -eq $descriptor.DiscretionaryAcl -or $descriptor.DiscretionaryAcl.Count -ne $rules.Count) { throw 'Unverified DACL' }; " +
  "[pscustomobject]@{ " +
  "user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; " +
  "owner = $descriptor.Owner.Value; " +
  "rules = @($rules | ForEach-Object { " +
  "[pscustomobject]@{ type = [string]$_.AccessControlType; sid = $_.IdentityReference.Value } " +
  "}) " +
  "} | ConvertTo-Json -Depth 4 -Compress";

function isSid(value: unknown): value is string {
  return typeof value === "string" && /^S-1(?:-\d+)+$/.test(value);
}

function isPrivateAcl(stdout: string): boolean {
  const report = JSON.parse(stdout) as { user?: unknown; owner?: unknown; rules?: unknown } | null;
  if (!report || !isSid(report.user) || !isSid(report.owner) || !Array.isArray(report.rules)) {
    return false;
  }
  const allowed = new Set([report.user, ...ALLOWED_SYSTEM_SIDS]);
  // 目录所有者可以修改 DACL，即使没有显式 Allow 规则也须属于允许集合。
  return (
    allowed.has(report.owner) &&
    report.rules.every(
      (rule: { type?: unknown; sid?: unknown } | null) =>
        isSid(rule?.sid) &&
        (rule.type === "Deny" || (rule.type === "Allow" && allowed.has(rule.sid))),
    )
  );
}

/**
 * 校验目录的 DACL 只对当前用户、SYSTEM 与 Administrators 开放。
 *
 * capability 文件可被同机其它账户读到即等于拿到上传通道：control.json / lease descriptor 里的
 * bearer 一旦泄露，同机任何进程都能用 CONNECT 代理借 publisher 身份上传。Windows 下新建目录
 * 继承父目录 ACL（例如 E:\ 根默认带 Authenticated Users / Users），POSIX `0700` 没有等价物，
 * 所以不能靠调用方布尔值声明"已验证"，必须在落盘前实测 Get-Acl：任何 Allow 规则的账户不在
 * 允许集合内即拒绝（Everyone、Authenticated Users、BUILTIN\Users 及其它账户）。Deny 规则只会
 * 收紧权限，不影响判定。非 win32 没有该语义，直接返回。
 */
export async function verifyWindowsPrivateDirectoryAcl(directory: string): Promise<void> {
  if (process.platform !== "win32") return;
  let verified: boolean;
  // 从 pwsh 7 启动的进程会把 PS7 的 Modules 目录排在 PSModulePath 前面，Windows PowerShell 5.1 子进程
  // 会加载到不兼容的 Microsoft.PowerShell.Security，Get-Acl 无法自动加载（ROG-9 实测
  // CouldNotAutoloadMatchingModule）。删掉该变量让 5.1 使用自身默认模块路径；不改变 DACL 校验内容。
  const env: NodeJS.ProcessEnv = { ...process.env, FENJUE_ACL_DIRECTORY: directory };
  delete env.PSModulePath;
  try {
    // powershell.exe 为系统自带 Windows PowerShell 5.1，不依赖是否安装 pwsh。
    const { stdout } = await run(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", READ_ACL_COMMAND],
      { ...outputOptions, env },
    );
    verified = isPrivateAcl(stdout);
  } catch {
    // 目录不存在、无权读取 ACL 或输出不可解析时关闭门禁，避免错误附带子进程输出。
    verified = false;
  }
  if (!verified) throw new Error("release-upload.controlDirectoryUnverified");
}
