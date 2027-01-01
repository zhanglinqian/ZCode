import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { promisify } from "node:util";

// 产品源码内部使用 .js 后缀的相对导入指向 .ts 文件（Node strip-only 不做该映射），
// 与 release-upload-endpoint.test.mjs 相同：仅在本测试进程内把找不到的 .js 回退到同名 .ts。
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (error?.code === "ERR_MODULE_NOT_FOUND" && specifier.endsWith(".js")) {
        return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
      }
      throw error;
    }
  },
});

const { verifyWindowsPrivateDirectoryAcl } = await import(
  "../../packages/desktop/src/shared/paired-devices/release-upload/windowsAcl.ts"
);

const run = promisify(execFile);

// 有意不清理本进程的 PSModulePath：从 pwsh 7 启动 node 时它含 PS7 Modules 目录，会让
// powershell.exe 5.1 子进程 Get-Acl 无法自动加载（ROG-9 实测）。产品函数须自行处理该继承环境。

test(
  "release-upload windows acl: profile directory passes, Users grant rejects, removal restores",
  // 非 win32 下该门禁为空操作且没有 icacls/Get-Acl，整体跳过。
  { skip: process.platform !== "win32" ? "requires win32" : false },
  async (t) => {
    // 正向样本放在用户 profile 下：其继承 ACL 只有当前用户、SYSTEM 与 Administrators。
    // 注意不能放 %LOCALAPPDATA%：实测某些机器会额外继承本机自定义组（如 CodexSandboxUsers）。
    const directory = await mkdtemp(join(homedir(), "release-upload-acl-test-"));
    t.after(async () => {
      await run("icacls", [directory, "/remove", "Users"]).catch(() => {});
      await rm(directory, { recursive: true, force: true });
    });
    const unverified = /release-upload\.controlDirectoryUnverified/;

    await verifyWindowsPrivateDirectoryAcl(directory);
    // 目录不存在/无法读取 DACL 一律 fail-closed。
    await assert.rejects(
      () => verifyWindowsPrivateDirectoryAcl(join(directory, "missing")),
      unverified,
    );

    // 负向：把 BUILTIN\Users 加成 Allow，等于同机其它账户可读 capability，必须拒绝。
    await run("icacls", [directory, "/grant", "Users:(OI)(CI)F"]);
    await assert.rejects(() => verifyWindowsPrivateDirectoryAcl(directory), unverified);

    // 复原后再次通过，证明上面的拒绝确实来自新增的 Users 规则而非恒拒绝。
    await run("icacls", [directory, "/remove", "Users"]);
    await verifyWindowsPrivateDirectoryAcl(directory);
  },
);
