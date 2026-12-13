import { copyFile, mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ExecutionRequest } from "@zcode/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { resolveReadableBashOutputPath, type BashOutputRoots } from "../src/exec/bash-output-path.js";
import { NodeExecutionAdapter } from "../src/exec/node-execution-adapter.js";
import { sanitizePathSegment } from "../src/exec/execution-utils.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

// 故意带上会被 sanitizePathSegment 改写的字符：校验比对的是清洗后的名字，不是原始 ID。
const SESSION_ID = "ses_export/with:odd chars";
const TOOL_CALL_ID = "toolu_export:odd/chars";
const ids = { sessionId: SESSION_ID, toolCallId: TOOL_CALL_ID };

/**
 * 真实跑一遍执行器，取它产出的 stdout 输出文件路径和它当时用的两个根。
 * 正例必须用这条路径：要证明的是「写入侧产出的路径校验认得」，手拼路径只能证明「我拼的我认得」。
 */
async function runExecutor(useTempRoot: boolean) {
  const root = await mkdtemp(join(tmpdir(), "zcode-output-path-"));
  roots.push(root);
  const outputRootDir = join(root, "data-root", "cli", "exec");
  const bashOutputTempDir = useTempRoot ? join(root, "temporary-output") : undefined;
  // 执行器不负责建临时父目录（生产环境传的是 tmpdir()），这里得先建好。
  if (bashOutputTempDir) await mkdir(bashOutputTempDir, { recursive: true });
  const executorRoots: BashOutputRoots = { outputRootDir, bashOutputTempDir };
  const adapter = new NodeExecutionAdapter(executorRoots);
  const request: ExecutionRequest = {
    command: {
      mode: "shell",
      shellProfile: "posix-bash",
      shellOverride: {
        dialect: "posix",
        path: "/bin/bash",
        display: { name: "bash" },
        source: "user-config",
      },
      command: "printf 'hello\\n'",
    },
    cwd: root,
    timeoutMs: 10_000,
    outputLimit: {
      maxInlineBytes: 30_000,
      maxArtifactBytes: 64 * 1024 ** 2,
      persistOutput: "always",
    },
    trace: {
      sessionId: SESSION_ID,
      attributes: { toolCallId: TOOL_CALL_ID },
    } as ExecutionRequest["trace"],
  };
  const result = await adapter.run(request);
  await adapter.close();
  const artifactPath = result.stdout?.artifactPath;
  if (artifactPath === undefined) throw new Error("executor did not report an artifactPath");
  return { artifactPath, roots: executorRoots };
}

describe("resolveReadableBashOutputPath", () => {
  it.each([
    ["temp root", true],
    ["fallback root", false],
  ])("accepts the path the executor itself produced (%s)", async (_label, useTempRoot) => {
    const { artifactPath, roots } = await runExecutor(useTempRoot);
    // 返回的是 realpath 之后的位置：macOS 上临时目录 /var 是 /private/var 的链接。
    await expect(resolveReadableBashOutputPath(artifactPath, ids, roots)).resolves.toBe(
      await realpath(artifactPath),
    );
  });

  it("rejects a relative path", async () => {
    const { artifactPath, roots } = await runExecutor(true);
    await expect(
      resolveReadableBashOutputPath(basename(artifactPath), ids, roots),
    ).resolves.toBeNull();
  });

  it("rejects when the session directory is not this session's", async () => {
    const { artifactPath, roots } = await runExecutor(true);
    await expect(
      resolveReadableBashOutputPath(artifactPath, { ...ids, sessionId: "ses_other" }, roots),
    ).resolves.toBeNull();
  });

  it("rejects when the file is not this tool call's", async () => {
    const { artifactPath, roots } = await runExecutor(true);
    await expect(
      resolveReadableBashOutputPath(artifactPath, { ...ids, toolCallId: "toolu_other" }, roots),
    ).resolves.toBeNull();
  });

  it("rejects when the file is gone (cleaned by the OS)", async () => {
    const { artifactPath, roots } = await runExecutor(true);
    await rm(artifactPath);
    await expect(resolveReadableBashOutputPath(artifactPath, ids, roots)).resolves.toBeNull();
  });

  it("rejects a path outside both roots even when every name matches", async () => {
    const { artifactPath, roots } = await runExecutor(true);
    const elsewhere = join(roots.outputRootDir, "..", "..", "..", "elsewhere");
    const copy = join(elsewhere, basename(dirname(artifactPath)), basename(artifactPath));
    await mkdir(dirname(copy), { recursive: true });
    await copyFile(artifactPath, copy);
    await expect(resolveReadableBashOutputPath(copy, ids, roots)).resolves.toBeNull();
  });

  it("rejects a session directory that is a symlink pointing outside the roots", async () => {
    const { artifactPath, roots } = await runExecutor(true);
    // 在降级根下造一个名字完全正确的会话目录，但它是指向别处的链接。
    const outside = join(roots.outputRootDir, "..", "..", "..", "outside");
    await mkdir(outside, { recursive: true });
    await copyFile(artifactPath, join(outside, basename(artifactPath)));
    await mkdir(roots.outputRootDir, { recursive: true });
    const link = join(roots.outputRootDir, sanitizePathSegment(SESSION_ID));
    await symlink(outside, link, "dir");
    await expect(
      resolveReadableBashOutputPath(join(link, basename(artifactPath)), ids, roots),
    ).resolves.toBeNull();
  });

  it("rejects a real output file when the caller's roots are not the ones the executor used", async () => {
    // 校验只认调用方传入的根，自己不从环境变量推。传错根 = 合法文件读不到。
    // 所以调用方必须把创建执行器时用的那两个选项原值传进来（见函数注释）。
    const { artifactPath, roots } = await runExecutor(true);
    const wrong = {
      outputRootDir: join(roots.outputRootDir, "..", "..", "another-root"),
      bashOutputTempDir: join(roots.bashOutputTempDir!, "..", "another-tmp"),
    };
    await expect(resolveReadableBashOutputPath(artifactPath, ids, wrong)).resolves.toBeNull();
  });
});
