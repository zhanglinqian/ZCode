import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const supervisor = fileURLToPath(new URL("../fenjue-release-supervisor.mjs", import.meta.url));
const launcher = fileURLToPath(new URL("../fenjue-release-launcher.mjs", import.meta.url));
const linuxRelease = fileURLToPath(new URL("../fenjue-release-linux.mjs", import.meta.url));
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

async function makeStrictFixture(t, uploadCodes, { failHost = false, cancelUpload = false } = {}) {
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
    const args = process.argv.slice(2);
    const [first, second, , runId] = args;
    const linux = first === '-endpoint';
    const dir = process.env.FENJUE_RELEASE_UPLOAD_CONTROL_DIR;
    const event = linux ? args.find(arg => ['stage', 'progress', 'upload', 'seal'].includes(arg)) : first === 'bridge' ? second : first;
    const deadline = process.env.${deadlineEnv};
    if (process.env.FIXTURE_DEADLINE) assert.equal(deadline, process.env.FIXTURE_DEADLINE);
    else if (fs.existsSync('original-deadline')) assert.equal(deadline, fs.readFileSync('original-deadline', 'utf8'));
    else fs.writeFileSync('original-deadline', deadline);
    assert.equal(process.env.FENJUE_RELEASE_REQUIRE_P2P, '1');
    fs.appendFileSync('events', event + '\\n');
    if (event === 'prepare') {
      assert.equal(process.argv[7], 'a'.repeat(32));
      assert.equal(dir, fs.readFileSync('fixture-control-dir', 'utf8'));
      fs.appendFileSync('leases', runId + '\\n');
      console.log(path.join(dir, runId + '.json'));
    }
    if (linux && ['stage', 'progress', 'seal'].includes(event)) {
      const state = args[args.indexOf('-state') + 1];
      const version = '4.2.10-fixture';
      const stem = path.join(state, 'linux-x64-' + version);
      const hash = bytes => require('node:crypto').createHash('sha256').update(bytes).digest('hex');
      if (event === 'stage') {
        const files = fs.readdirSync(args.at(-1)).map(pathname => {
          const bytes = fs.readFileSync(path.join(args.at(-1), pathname));
          return { path: pathname, size: bytes.length, sha256: hash(bytes) };
        });
        const raw = JSON.stringify({ platform: 'linux-x64', version, channel: 'preview', files });
        fs.writeFileSync(stem + '.json', raw);
        fs.writeFileSync(stem + '.sig', Buffer.alloc(64, 7));
        if (process.env.FIXTURE_DISCONNECT === 'stage') {
          fs.writeFileSync('disconnect', 'stage');
          setInterval(() => {}, 1000);
        } else console.log(hash(raw));
      } else if (event === 'progress') {
        console.log(JSON.stringify({ ready: process.env.FIXTURE_INACTIVE !== '1', platform: 'linux-x64', version, filesTotal: 4 }));
      } else if (process.env.FIXTURE_DISCONNECT === 'seal') {
        fs.writeFileSync('disconnect', 'seal');
        setInterval(() => {}, 1000);
      }
    }
    if (event === 'upload') {
      const leases = fs.readFileSync('leases', 'utf8').trim().split('\\n');
      assert.equal(process.env.${descriptorEnv}, path.join(dir, leases.at(-1) + '.json'));
      if (linux && !fs.existsSync('persisted-offset')) {
        fs.writeFileSync('persisted-offset', '17');
        if (process.env.FIXTURE_DISCONNECT === 'upload') {
          fs.writeFileSync('disconnect', 'upload');
          setInterval(() => {}, 1000);
        }
      } else if (linux) {
        assert.equal(fs.readFileSync('persisted-offset', 'utf8'), '17');
        fs.appendFileSync('events', 'resumed from 17\\n');
        if (process.env.FIXTURE_DROP_TWICE === '1') {
          fs.writeFileSync('disconnect', 'upload');
          setInterval(() => {}, 1000);
        }
      } else if (${cancelUpload}) {
        console.log('upload-started');
        setInterval(() => {}, 1000);
      } else {
        process.exitCode = ${JSON.stringify(uploadCodes)}[leases.length - 1] ?? 1;
      }
    }
  `,
    { mode: 0o700 },
  );
  return { cwd, head };
}

async function runStrictFixture(t, uploadCodes, options = {}) {
  const { cancelUpload = false, normalizeStatus = false } = options;
  const { cwd, head } = await makeStrictFixture(t, uploadCodes, options);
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

const linuxVersion = "4.2.10-fixture";
const linuxBase = `build/fenjue-releases/${linuxVersion}/linux-x64`;
const linuxStem = `${linuxBase}/state/linux-x64-${linuxVersion}`;

async function linuxFixture(t, extraEnv = {}) {
  const { cwd, head } = await makeStrictFixture(t, []);
  const source = join(cwd, "build", "fenjue-releases", linuxVersion, "linux-build");
  await mkdir(source, { recursive: true });
  await writeFile(
    join(source, "latest-linux.yml"),
    `version: ${linuxVersion}\nfiles: [{url: Fixture.AppImage}]\n`,
  );
  await writeFile(join(source, "Fixture.AppImage"), "fixture AppImage bytes");
  await mkdir(join(cwd, "scripts"));
  for (const file of [
    "fenjue-release-supervisor.mjs",
    "fenjue-release-linux.mjs",
    "fenjue-release-linux-execution.mjs",
    "fenjue-release-upload-hook.mjs",
  ]) {
    await copyFile(new URL(`../${file}`, import.meta.url), join(cwd, "scripts", file));
  }
  await symlink(
    fileURLToPath(new URL("../../node_modules/", import.meta.url)),
    join(cwd, "node_modules"),
  );
  const desktop = join(cwd, "packages/desktop/scripts");
  await mkdir(desktop, { recursive: true });
  await writeFile(
    join(desktop, "sign-fenjue-update.mjs"),
    `import { writeFileSync } from "node:fs";
    writeFileSync(process.argv[2] + ".sig", "a".repeat(88));`,
  );
  await writeFile(
    join(desktop, "fenjue-update-manifest.mjs"),
    `import { copyFileSync } from "node:fs";
    copyFileSync(process.argv[3], process.argv[5]);`,
  );
  await writeFile(join(desktop, "verify-fenjue-release.mjs"), `console.log("[gate] ok fixture");`);
  await writeFile(
    join(cwd, "ssh"),
    `#!/usr/bin/env node
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    const command = process.argv.at(-1);
    const query = command.includes("'status'");
    const remote = spawn('/bin/bash', ['-c', command], { stdio: [query ? 'ignore' : 'pipe', 'inherit', 'inherit'] });
    if (!query) {
      process.stdin.pipe(remote.stdin);
      remote.stdin.on('error', () => {});
    }
    const marker = '${linuxBase}/state/linux-x64-${linuxVersion}';
    const timer = !query && setInterval(() => {
      if (!fs.existsSync('disconnect')) return;
      fs.unlinkSync('disconnect');
      if (process.env.FIXTURE_TAMPER === 'signature') fs.writeFileSync(marker + '.sig', Buffer.alloc(64, 9));
      if (process.env.FIXTURE_TAMPER === 'file') fs.writeFileSync('${linuxBase}/release/Fixture.AppImage', 'FIXTURE AppImage bytes');
      if (process.env.FIXTURE_TAMPER === 'head') fs.writeFileSync('git', ${JSON.stringify(`#!/bin/sh
if [ "$1" = rev-parse ]; then printf '%s\n' ${"b".repeat(40)}; fi
`)});
      remote.stdin.end();
      process.exit(255);
    }, 10);
    remote.on('close', code => { clearInterval(timer); process.stdin.pause(); process.exitCode = code; });
  `,
    { mode: 0o700 },
  );
  const env = { ...process.env, HOME: cwd, PATH: `${cwd}:${process.env.PATH}`, ...extraEnv };
  const run = (...args) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    });
    let output = "";
    child.stdout.on("data", (data) => {
      output += data;
    });
    child.stderr.on("data", (data) => {
      output += data;
    });
    return once(child, "close").then(([code]) => ({ code, output }));
  };
  const launchRelease = () =>
    run(
      launcher,
      "--wsl-linux",
      "fixture-wsl",
      cwd,
      process.execPath,
      head,
      linuxVersion,
      "preview",
      "a".repeat(64),
      "unused-fixture-key",
      cwd,
      "https://fixture.invalid",
      "http://fixture.invalid/",
    );
  const events = async () => (await readFile(join(cwd, "events"), "utf8")).trim().split("\n");
  return { cwd, run, launchRelease, events };
}

test(
  "Linux SSH loss resumes once from the original stage and deadline",
  strictOptions,
  async (t) => {
    const fixture = await linuxFixture(t, { FIXTURE_DISCONNECT: "upload" });
    const attempts = await Promise.all([fixture.launchRelease(), fixture.launchRelease()]);
    const result = attempts.find(({ code }) => code === 0);
    assert.ok(result, JSON.stringify(attempts));
    assert.match(attempts.find(({ code }) => code === 1).output, /EEXIST/);
    assert.match(result.output, /resuming Linux execution .* once/);
    assert.deepEqual(await fixture.events(), [
      "ready",
      "stage",
      "prepare",
      "upload",
      "stop",
      "host EOF",
      "ready",
      "progress",
      "prepare",
      "upload",
      "resumed from 17",
      "stop",
      "seal",
      "host EOF",
    ]);
    const original = JSON.parse(
      await readFile(join(fixture.cwd, linuxBase, "execution/1/record.json"), "utf8"),
    );
    const status = await fixture.run(linuxRelease, "status", linuxVersion, original.runId, "1");
    assert.equal(JSON.parse(status.output).cleanup.exitCode, 129);
    assert.equal((await fixture.launchRelease()).code, 1);
    assert.equal((await fixture.events()).filter((event) => event === "stage").length, 1);
  },
);

for (const [label, env, expected] of [
  ["original signature changed", { FIXTURE_TAMPER: "signature" }, /signed Linux manifest changed/],
  ["local AppImage changed", { FIXTURE_TAMPER: "file" }, /Linux release digest changed/],
  ["candidate inactive", { FIXTURE_INACTIVE: "1" }, /original Linux candidate is unavailable/],
  ["pinned source HEAD changed", { FIXTURE_TAMPER: "head" }, /publisher source does not match/],
]) {
  test(`Linux recovery stops when ${label}`, strictOptions, async (t) => {
    const fixture = await linuxFixture(t, { FIXTURE_DISCONNECT: "upload", ...env });
    const result = await fixture.launchRelease();
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, expected);
    const events = await fixture.events();
    assert.equal(events.filter((event) => event === "stage").length, 1);
    assert.equal(events.filter((event) => event === "upload").length, 1);
    assert.equal(events.includes("seal"), false);
  });
}

test("Linux stage loss leaves original state and never stages again", strictOptions, async (t) => {
  const fixture = await linuxFixture(t, { FIXTURE_DISCONNECT: "stage" });
  const result = await fixture.launchRelease();
  assert.equal(result.code, 255, result.output);
  await access(join(fixture.cwd, `${linuxStem}.json`));
  await assert.rejects(access(join(fixture.cwd, linuxBase, "execution/2")), { code: "ENOENT" });
  assert.deepEqual(await fixture.events(), ["ready", "stage", "host EOF"]);
});

test("Linux second SSH loss cannot start a third attempt", strictOptions, async (t) => {
  const fixture = await linuxFixture(t, { FIXTURE_DISCONNECT: "upload", FIXTURE_DROP_TWICE: "1" });
  const result = await fixture.launchRelease();
  assert.equal(result.code, 255, result.output);
  const events = await fixture.events();
  assert.equal(events.filter((event) => event === "stage").length, 1);
  assert.equal(events.filter((event) => event === "upload").length, 2);
  assert.equal(events.includes("seal"), false);
});

test(
  "Linux journal fences a live owner and concurrent recovery attempts",
  strictOptions,
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "fenjue-release-journal-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const module = new URL("../fenjue-release-linux-execution.mjs", import.meta.url).href;
    const script = `
    import assert from 'node:assert/strict';
    import { readFile, writeFile } from 'node:fs/promises';
    import { beginLinuxRelease, linuxReleaseStatus } from ${JSON.stringify(module)};
    const options = { runId: 'a'.repeat(36), attempt: 1, version: '${linuxVersion}', channel: 'preview', head: 'a'.repeat(40), deadline: Date.now() + 30_000 };
    const cleanup = await beginLinuxRelease(options);
    const recordPath = '${linuxBase}/execution/1/record.json';
    const record = JSON.parse(await readFile(recordPath, 'utf8'));
    record.phase = 'uploading';
    record.candidate = { id: 'a'.repeat(64), signature: 'b'.repeat(64) };
    await writeFile(recordPath, JSON.stringify(record));
    const recovery = { ...options, attempt: 2 };
    const running = await linuxReleaseStatus(options.version, options.runId, 1);
    assert.equal(running.state, 'running');
    assert.equal(running.cleanup, null);
    await assert.rejects(beginLinuxRelease(recovery), /did not authorize recovery/);
    await assert.rejects(beginLinuxRelease({ ...options, runId: 'b'.repeat(36) }), { code: 'EEXIST' });
    await cleanup(129, true);
    await assert.rejects(beginLinuxRelease({ ...recovery, deadline: recovery.deadline + 1 }), /did not authorize recovery/);
    const outcomes = await Promise.allSettled([beginLinuxRelease(recovery), beginLinuxRelease(recovery)]);
    assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
    assert.equal(outcomes.find(outcome => outcome.status === 'rejected').reason.code, 'EEXIST');
  `;
    const worker = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    worker.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const [code] = await once(worker, "close");
    assert.equal(code, 0, stderr);
  },
);

test(
  "Linux uncertain seal permits only marker and Range verification",
  strictOptions,
  async (t) => {
    const fixture = await linuxFixture(t, { FIXTURE_DISCONNECT: "seal" });
    const result = await fixture.launchRelease();
    assert.equal(result.code, 76, result.output);
    assert.equal((await fixture.events()).filter((event) => event === "seal").length, 1);
    await assert.rejects(access(join(fixture.cwd, linuxBase, "execution/2")), { code: "ENOENT" });
    const raw = await readFile(join(fixture.cwd, `${linuxStem}.json`));
    const { createHash } = await import("node:crypto");
    const manifestId = createHash("sha256").update(raw).digest("hex");
    const { files } = JSON.parse(raw);
    let marker;
    let wrongSize = false;
    const server = createServer((request, response) => {
      const name = decodeURIComponent(request.url.slice(1));
      if (name === ".sealed.json" && marker) return response.end(JSON.stringify(marker));
      const file = files.find(({ path }) => path === name);
      if (!file) return response.writeHead(404).end();
      assert.equal(request.headers.range, "bytes=0-0");
      response
        .writeHead(206, { "Content-Range": `bytes 0-0/${file.size + Number(wrongSize)}` })
        .end("a");
    });
    server.listen(0, "127.0.0.1");
    t.after(() => server.close());
    await once(server, "listening");
    const probe = async () =>
      JSON.parse(
        (
          await fixture.run(
            linuxRelease,
            "verify-seal",
            linuxVersion,
            "preview",
            `http://127.0.0.1:${server.address().port}/`,
          )
        ).output,
      );
    assert.match((await probe()).reason, /seal marker HTTP 404/);
    marker = {
      manifestId: "b".repeat(64),
      platform: "linux-x64",
      version: linuxVersion,
      channel: "preview",
    };
    assert.match((await probe()).reason, /marker does not match/);
    marker.manifestId = manifestId;
    marker.filesDigest = "c".repeat(64);
    assert.match((await probe()).reason, /inventory digest does not match/);
    const inventory = files.map(({ path, size, sha256 }) => ({
      path,
      key: `${linuxVersion}/linux-x64/${path}`,
      size,
      sha256,
    }));
    marker.filesDigest = createHash("sha256").update(JSON.stringify(inventory)).digest("hex");
    wrongSize = true;
    assert.match((await probe()).reason, /range\/size mismatch/);
    wrongSize = false;
    assert.equal((await probe()).sealed, true);
  },
);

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
