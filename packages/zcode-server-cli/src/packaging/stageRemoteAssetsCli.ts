import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SOURCE_SERVER_REMOTE_RELEASE_TARGETS,
  beginSourceServerRemoteReleaseGeneration,
  collectSourceServerRemoteReleaseArchives,
} from "./remoteAssetRelease.js";

async function run(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    // Bug 原因：Windows 上 pnpm 只以 .cmd/.ps1 shim 存在，Node 不经 shell 无法解析，
    // spawn("pnpm") 直接 ENOENT；e2e onPrepare 自动 prepare:remote-assets 时因此 fatal。
    // 与 wdio.conf.ts runPnpmWorkspaceCommand 一致，仅 Windows 交给 shell 解析 shim；
    // 当前参数均无空格，无需额外转义。
    const child = spawn(command, [...args], {
      cwd,
      env,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    child.once("error", rejectPromise);
    child.once("exit", (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`${command} ${args.join(" ")} exited with code ${code}`));
    });
  });
}

async function main(): Promise<void> {
  const startedAt = performance.now();
  const linuxOnly = process.argv.slice(2).includes("--linux");
  // Desktop prepare:agent-bundle or E2E onPrepare can declare the current bundle ready for all targets.
  const callerBuiltAgent = process.argv.slice(2).includes("--skip-agent-build");
  const targets = linuxOnly
    ? SOURCE_SERVER_REMOTE_RELEASE_TARGETS.filter((target) => target.startsWith("linux-"))
    : SOURCE_SERVER_REMOTE_RELEASE_TARGETS;
  const env = { ...process.env };
  if (linuxOnly) {
    // Linux 开发入口与 dev:desktop 共用 production 默认值，避免远端模型配置退回 test。
    // 原全平台入口继续沿用通用构建器的环境选择规则。
    const zcodeEnv = env.ZCODE_ENV?.trim().toLowerCase() || "production";
    if (zcodeEnv !== "test" && zcodeEnv !== "production") {
      throw new Error(`Invalid ZCODE_ENV for prepare:remote-assets:linux: ${zcodeEnv}`);
    }
    env.ZCODE_ENV = zcodeEnv;
  }
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const repoRoot = resolve(packageRoot, "../..");
  const { version } = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8")) as {
    version: string;
  };
  const versionReleaseDir = join(repoRoot, "packages/desktop/mock-cdn/releases", version);
  await beginSourceServerRemoteReleaseGeneration({ versionReleaseDir });
  const serverBuildStartedAt = performance.now();
  await run("pnpm", ["--filter", "@zcode/server-cli", "build"], repoRoot, env);
  console.log(`[stage:timing] server-cli-build=${Math.round(performance.now() - serverBuildStartedAt)}ms`);
  if (!callerBuiltAgent) {
    // Build the current pinned Agent bundle once before target fan-out; stageCli then only validates/reuses it.
    const agentBuildStartedAt = performance.now();
    await run(
      process.execPath,
      [join(repoRoot, "scripts/build-desktop-agent-cli.mjs")],
      repoRoot,
      env,
    );
    console.log(`[stage:timing] agent-bundle-build=${Math.round(performance.now() - agentBuildStartedAt)}ms`);
  } else {
    console.log("[stage:timing] agent-bundle=caller-built-reused");
  }
  // Each stageCli writes target-specific release/component/native-tool paths. stage.ts and
  // stageArchives.ts isolate .components/<target>, so the four archivers can run concurrently.
  // Join every target even after a failure so no child staging process outlives this CLI call.
  const targetStageStartedAt = performance.now();
  const stagedTargets = await Promise.allSettled(
    targets.map(async (target) => {
      const targetStartedAt = performance.now();
      try {
        await run(
          "pnpm",
          [
            "--filter",
            "@zcode/server-cli",
            "exec",
            "tsx",
            "src/packaging/stageCli.ts",
            "--target",
            target,
            ...(linuxOnly ? ["--skip-component-archives"] : []),
            "--skip-agent-build",
          ],
          repoRoot,
          env,
        );
        console.log(`[stage:timing] target=${target} total=${Math.round(performance.now() - targetStartedAt)}ms`);
      } catch (error) {
        console.log(`[stage:timing] target=${target} failed-after=${Math.round(performance.now() - targetStartedAt)}ms`);
        throw error;
      }
    }),
  );
  console.log(`[stage:timing] target-stage-fanout=${Math.round(performance.now() - targetStageStartedAt)}ms`);
  const stageFailures = stagedTargets.flatMap((result, index) =>
    result.status === "rejected" ? [`${targets[index]}: ${String(result.reason)}`] : [],
  );
  if (stageFailures.length > 0)
    throw new Error(`Source Server target staging failed: ${stageFailures.join("; ")}`);
  const collectStartedAt = performance.now();
  const collected = await collectSourceServerRemoteReleaseArchives({
    distReleaseDir: join(packageRoot, "dist-release"),
    versionReleaseDir,
    version,
    targets,
  });
  console.log(`[stage:timing] collect-archives-descriptor=${Math.round(performance.now() - collectStartedAt)}ms`);
  console.log(`[stage:timing] total=${Math.round(performance.now() - startedAt)}ms`);
  for (const path of collected) console.log(`[source-server-release] ${path}`);
}

await main();
