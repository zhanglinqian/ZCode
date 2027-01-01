import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const supervisor = fileURLToPath(new URL("../fenjue-release-supervisor.mjs", import.meta.url));
const launcher = fileURLToPath(new URL("../fenjue-release-launcher.mjs", import.meta.url));
const deadlineEnv = "FENJUE_RELEASE_DEADLINE_AT";
const descriptorEnv = "FENJUE_RELEASE_UPLOAD_DESCRIPTOR_PATH";

function launch(t, options, command, { cwd, env = {}, watchStdin = false } = {}) {
  const child = spawn(process.execPath, [supervisor, ...options, "--", ...command], {
    cwd,
    env: { ...process.env, [deadlineEnv]: "", ...env },
    stdio: [watchStdin ? "pipe" : "ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin?.end();
      child.kill();
    }
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text) => {
    stdout += text;
  });
  child.stderr.setEncoding("utf8").on("data", (text) => {
    stderr += text;
  });
  const result = once(child, "close").then(([code]) => ({ code, stdout, stderr }));
  return { child, result };
}

const testOptions = { timeout: 30_000 };

test(
  "preserves a wrapper exit code and uses the same earlier deadline in its child",
  testOptions,
  async (t) => {
    const deadline = new Date(Date.now() + 60_000).toISOString();
    const worker = `console.log(process.env.${deadlineEnv}); console.log(process.env.${descriptorEnv});`;
    const wrapper = `const { spawnSync } = require('node:child_process');
    for (let step = 0; step < 3; step++) {
      const result = spawnSync(process.execPath, ['-e', process.argv[1]], { stdio: 'inherit' });
      if (result.status !== 0) process.exit(1);
    }
    process.exit(42);`;
    const { result } = launch(t, [], [process.execPath, "-e", wrapper, worker], {
      env: { [deadlineEnv]: deadline, [descriptorEnv]: "/ignored-inherited-descriptor" },
    });
    const observed = await result;
    assert.equal(observed.code, 42, observed.stderr);
    assert.deepEqual(observed.stdout.trim().split(/\r?\n/), [
      deadline,
      "undefined",
      deadline,
      "undefined",
      deadline,
      "undefined",
    ]);
  },
);

test("EOF after startup cancels the wrapper and removes its descendant", testOptions, async (t) => {
  const script = `const child = require('node:child_process').spawn(process.execPath,
    ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    child.once('spawn', () => console.log(child.pid)); setInterval(() => {}, 1000);`;
  const { child, result } = launch(t, ["--watch-stdin"], [process.execPath, "-e", script], {
    watchStdin: true,
    env: { [deadlineEnv]: new Date(Date.now() + 20_000).toISOString() },
  });
  const [text] = await Promise.race([
    once(child.stdout, "data"),
    result.then(({ stderr }) => {
      throw new Error(stderr);
    }),
  ]);
  const pid = Number(text.trim());
  assert.ok(pid > 0);
  child.stdin.end();
  const observed = await result;
  assert.equal(observed.code, 129, observed.stderr);
  await assertNotLive(pid);
});

async function assertNotLive(pid) {
  if (process.platform === "linux") {
    // WSL 的 PID 1 可能暂时保留已退出的僵尸进程。
    const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (stat) assert.match(stat, /\) Z /);
  } else {
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  }
}

test(
  "local runner outlives the DWF kill grace to clean a stubborn process group",
  {
    ...testOptions,
    skip: process.platform === "win32",
  },
  async (t) => {
    const child = spawn(
      process.execPath,
      [
        launcher,
        "--local",
        supervisor,
        "--watch-stdin",
        "--",
        process.execPath,
        "-e",
        `process.on('SIGTERM', () => {}); console.log(process.pid); setInterval(() => {}, 1000);`,
      ],
      {
        detached: true,
        env: { ...process.env, [deadlineEnv]: new Date(Date.now() + 20_000).toISOString() },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    t.after(() => child.kill());
    const closed = once(child, "close");
    const [text] = await once(child.stdout, "data");
    const pid = Number(text.toString().trim());
    assert.ok(pid > 0);
    process.kill(-child.pid, "SIGTERM");
    await delay(750);
    process.kill(-child.pid, "SIGKILL");
    assert.deepEqual(await closed, [null, "SIGKILL"]);
    await assertNotLive(pid);
  },
);

test(
  "deadlines expire before work and partial bridge configuration fails closed",
  testOptions,
  async (t) => {
    const command = [process.execPath, "-p", "'unexpected'"];
    const expired = launch(t, [], command, { env: { [deadlineEnv]: new Date(0).toISOString() } });
    const partial = launch(t, ["--bridge-helper", process.execPath], command, {
      env: { [deadlineEnv]: new Date(Date.now() + 60_000).toISOString() },
    });
    const [timedOut, misconfigured] = await Promise.all([expired.result, partial.result]);
    assert.equal(timedOut.code, 124, timedOut.stderr);
    assert.equal(misconfigured.code, 1);
    assert.match(misconfigured.stderr, /bridge mode requires/);
    assert.equal(timedOut.stdout + misconfigured.stdout, "");
  },
);

test(
  "explicit bridge renew failure cancels publishing and stops the bridge",
  testOptions,
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "fenjue-release-test-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const descriptor = join(cwd, "fake-descriptor.json");
    const deadline = new Date(Date.now() + 60_000).toISOString();
    await writeFile(
      join(cwd, "bridge"),
      `const fs = require('node:fs');
    const action = process.argv[2];
    fs.appendFileSync('bridge-calls', action + ' ' + process.env.${deadlineEnv} + '\\n');
    if (action === 'prepare') console.log(${JSON.stringify(descriptor)});
    if (action === 'renew') process.exitCode = 7;`,
    );
    const { result } = launch(
      t,
      [
        "--bridge-helper",
        process.execPath,
        "--run-id",
        "fixture-run",
        "--peer-device-id",
        "fixture-peer",
      ],
      [
        process.execPath,
        "-e",
        `console.log(process.env.${descriptorEnv}); setInterval(() => {}, 1000)`,
      ],
      {
        cwd,
        env: { [deadlineEnv]: deadline, FENJUE_RELEASE_UPLOAD_CONTROL_DIR: cwd },
      },
    );
    const observed = await result;
    assert.equal(observed.code, 1);
    assert.equal(observed.stdout.trim(), descriptor);
    assert.match(observed.stderr, /bridge renew exited with code 7/);
    assert.deepEqual((await readFile(join(cwd, "bridge-calls"), "utf8")).trim().split("\n"), [
      `prepare ${deadline}`,
      `renew ${deadline}`,
      `stop ${deadline}`,
    ]);
  },
);
