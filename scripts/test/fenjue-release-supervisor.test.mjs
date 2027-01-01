import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
const strictOptions = { ...testOptions, skip: process.platform === "win32" };

test(
  "strict P2P retries only upload under a fresh lease and the original deadline",
  strictOptions,
  async (t) => {
    const observed = await runStrictFixture(t, [75, 0]);
    assert.equal(observed.code, 0, observed.stderr);
    assert.deepEqual(observed.events, [
      "ready",
      "stage",
      "prepare",
      "upload",
      "stop",
      "prepare",
      "upload",
      "stop",
      "seal",
      "host EOF",
    ]);
    assert.equal(new Set(observed.leases).size, 2);
  },
);

test(
  "strict P2P preserves terminal upload errors and bounds connectivity retries",
  strictOptions,
  async (t) => {
    const terminal = await runStrictFixture(t, [42]);
    assert.equal(terminal.code, 42, terminal.stderr);
    assert.deepEqual(terminal.events, ["ready", "stage", "prepare", "upload", "stop", "host EOF"]);
    const disconnected = await runStrictFixture(t, [75, 75, 75, 0]);
    assert.equal(disconnected.code, 75, disconnected.stderr);
    assert.equal(disconnected.events.filter((event) => event === "upload").length, 3);
    assert.equal(new Set(disconnected.leases).size, 3);
    assert.equal(disconnected.events.includes("seal"), false);
  },
);

test(
  "strict P2P never runs the wrapper without standalone Host READY",
  strictOptions,
  async (t) => {
    const observed = await runStrictFixture(t, [], { failHost: true });
    assert.equal(observed.code, 1, observed.stderr);
    assert.deepEqual(observed.events, []);
    assert.match(observed.stderr, /Host.*before READY/);
  },
);

test(
  "strict P2P cancels the upload and releases the lease on SSH EOF",
  strictOptions,
  async (t) => {
    const observed = await runStrictFixture(t, [], { cancelUpload: true });
    assert.equal(observed.code, 129, observed.stderr);
    assert.deepEqual(observed.events, ["ready", "stage", "prepare", "upload", "stop", "host EOF"]);
  },
);

test(
  "strict P2P preserves exit 75 when a wrapper normalizes the status",
  strictOptions,
  async (t) => {
    const observed = await runStrictFixture(t, [75, 75, 75], { normalizeStatus: true });
    assert.equal(observed.code, 75, observed.stderr);
    assert.match(observed.stderr, /wrapper did not propagate/);
    assert.equal(observed.events.includes("seal"), false);
  },
);

async function runStrictFixture(
  t,
  uploadCodes,
  { failHost = false, cancelUpload = false, normalizeStatus = false } = {},
) {
  const cwd = await mkdtemp(join(tmpdir(), "fenjue-release-strict-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const base = join(cwd, ".fenjue-release", "p2p");
  await mkdir(base, { recursive: true });
  await writeFile(
    join(base, "config.json"),
    JSON.stringify({ interfaceName: "fixture link", peerDeviceId: "a".repeat(32) }),
  );
  await writeFile(
    join(base, "peer.mjs"),
    `
    import assert from 'node:assert/strict';
    import { appendFileSync, statSync, writeFileSync } from 'node:fs';
    import { dirname } from 'node:path';
    const base = dirname(process.argv[1]);
    const dir = process.argv.at(-1);
    assert.deepEqual(process.argv.slice(2, -1), ['--role', 'host', '--base', base, '--relay', 'wss://47.93.185.158/paired-relay/v1/ws', '--interface', 'fixture link', '--control-dir']);
    assert.equal(statSync(dir).mode & 0o077, 0);
    writeFileSync('fixture-control-dir', dir);
    console.log('not READY');
    if (${failHost}) process.exit(0);
    await new Promise(resolve => setTimeout(resolve, 80));
    appendFileSync('events', 'ready\\n');
    process.stdout.write('RE');
    setImmediate(() => console.log('ADY'));
    process.stdin.resume();
    process.stdin.on('end', () => appendFileSync('events', 'host EOF\\n'));
  `,
  );
  const head = "a".repeat(40);
  await writeFile(
    join(cwd, "git"),
    `#!/bin/sh\nif [ "$1" = rev-parse ]; then printf '%s\\n' '${head}'; fi\n`,
    { mode: 0o700 },
  );
  await writeFile(join(cwd, "go"), '#!/bin/sh\nshift 5\ncp ./fixture-publisher "$1"\n', {
    mode: 0o700,
  });
  await writeFile(
    join(cwd, "fixture-publisher"),
    `#!/usr/bin/env node
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const [first, second, , runId] = process.argv.slice(2);
    const dir = process.env.FENJUE_RELEASE_UPLOAD_CONTROL_DIR;
    const event = first === 'bridge' ? second : first;
    assert.equal(process.env.${deadlineEnv}, process.env.FIXTURE_DEADLINE);
    assert.equal(process.env.FENJUE_RELEASE_REQUIRE_P2P, '1');
    fs.appendFileSync('events', event + '\\n');
    if (event === 'prepare') {
      assert.equal(process.argv[7], 'a'.repeat(32));
      assert.equal(dir, fs.readFileSync('fixture-control-dir', 'utf8'));
      fs.appendFileSync('leases', runId + '\\n');
      console.log(path.join(dir, runId + '.json'));
    }
    if (event === 'upload') {
      const leases = fs.readFileSync('leases', 'utf8').trim().split('\\n');
      assert.equal(process.env.${descriptorEnv}, path.join(dir, leases.at(-1) + '.json'));
      if (${cancelUpload}) {
        console.log('upload-started');
        setInterval(() => {}, 1000);
      } else {
        process.exitCode = ${JSON.stringify(uploadCodes)}[leases.length - 1] ?? 1;
      }
    }
  `,
    { mode: 0o700 },
  );
  const wrapper = join(cwd, "wrapper.sh");
  await writeFile(
    wrapper,
    `set -eu
    "$FENJUE_RELEASE_PUBLISHER_BIN" stage
    "$FENJUE_RELEASE_UPLOAD_NODE" "$FENJUE_RELEASE_UPLOAD_SCRIPT" upload fixture version candidate${normalizeStatus ? " || exit 1" : ""}
    "$FENJUE_RELEASE_PUBLISHER_BIN" seal
  `,
  );
  const deadline = new Date(Date.now() + 60_000).toISOString();
  const { child, result } = launch(
    t,
    [
      "--require-p2p",
      "--publisher-head",
      head,
      "--publisher-go",
      join(cwd, "go"),
      "--publisher-wrapper",
      wrapper,
      ...(cancelUpload ? ["--watch-stdin"] : []),
    ],
    ["/bin/sh", wrapper],
    {
      cwd,
      watchStdin: cancelUpload,
      env: {
        HOME: cwd,
        PATH: `${cwd}:${process.env.PATH}`,
        FIXTURE_DEADLINE: deadline,
        [deadlineEnv]: deadline,
        [descriptorEnv]: "/unexpected-inherited-descriptor",
        FENJUE_RELEASE_UPLOAD_CONTROL_DIR: "/unexpected-inherited-control",
      },
    },
  );
  if (cancelUpload) {
    const [text] = await Promise.race([
      once(child.stdout, "data"),
      result.then(({ stderr }) => {
        throw new Error(stderr);
      }),
    ]);
    assert.equal(text.trim(), "upload-started");
    child.stdin.end();
  }
  const observed = await result;
  const controlDir = await readFile(join(cwd, "fixture-control-dir"), "utf8");
  await assert.rejects(access(controlDir), { code: "ENOENT" });
  const lines = async (name) =>
    (
      await readFile(join(cwd, name), "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return "";
      })
    )
      .trim()
      .split("\n")
      .filter(Boolean);
  return { ...observed, events: await lines("events"), leases: await lines("leases") };
}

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
