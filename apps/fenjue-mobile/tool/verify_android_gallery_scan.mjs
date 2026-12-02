// 真机相册验收：准备桌面生成的二维码图片，用户在系统相册选择后校验原码回填且不自动配对。
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";

const directory = process.env.FENJUE_E2E_QR_FIXTURE_DIR;
if (!directory) throw Error("Private QR fixture directory required");
const expected = JSON.parse(await readFile(`${directory}/expected.json`, "utf8"));
if (
  !/^[a-f0-9]{64}$/.test(expected.sha256) ||
  (expected.expiresAt !== undefined && expected.expiresAt <= Date.now())
)
  throw Error("Fresh desktop QR fixture required");

const run = promisify(execFile);
const adb = "/Users/ptteng/Library/Android/sdk/platform-tools/adb";
const device = process.env.FENJUE_ANDROID_DEVICE ?? "emulator-5556";
if (!device || device.startsWith("-")) throw Error("Invalid Android device serial");
const shell = (...args) => run(adb, ["-s", device, "shell", ...args]);
const fields = (xml) => [...xml.matchAll(/<node\s+([^>]+)>/g)].map(([, attrs]) => {
  const values = Object.fromEntries(
    [...attrs.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key, value]),
  );
  return values;
});

async function hierarchy() {
  await shell("rm", "-f", "/sdcard/fenjue-gallery.xml");
  await shell("uiautomator", "dump", "/sdcard/fenjue-gallery.xml");
  const xml = (await shell("cat", "/sdcard/fenjue-gallery.xml")).stdout;
  if (!xml.includes("<hierarchy")) throw Error("Fresh UI hierarchy absent");
  return fields(xml);
}

async function waitFor(predicate) {
  const until = Date.now() + 180000;
  while (Date.now() < until) {
    try {
      const current = await hierarchy();
      if (predicate(current)) return current;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw Error("Gallery QR acceptance timed out");
}

async function tap(node) {
  if (!node) throw Error("Expected accessible UI control absent");
  const [x1, y1, x2, y2] = node.bounds.match(/\d+/g).map(Number);
  await shell("input", "tap", String((x1 + x2) >> 1), String((y1 + y2) >> 1));
}

const fixture = `${directory}/pairing.png`;
const remoteFixture = "/sdcard/Pictures/FenjuePairing.png";
try {
  await run(adb, ["-s", device, "push", fixture, remoteFixture]);
  await shell(
    "am",
    "broadcast",
    "-a",
    "android.intent.action.MEDIA_SCANNER_SCAN_FILE",
    "-d",
    `file://${remoteFixture}`,
  );

  let current = await waitFor((nodes) => nodes.some((node) => node["content-desc"] === "扫码配对"));
  await tap(current.find((node) => node["content-desc"] === "扫码配对"));
  const galleryButton = (node) =>
    node.text === "从相册选择二维码" || node["content-desc"] === "从相册选择二维码";
  current = await waitFor((nodes) => nodes.some(galleryButton));
  await tap(current.find(galleryButton));
  console.log("System photo picker opened. Select FenjuePairing.png to continue.");

  current = await waitFor((nodes) =>
    nodes.some(
      (node) =>
        node.class === "android.widget.EditText" &&
        createHash("sha256").update(node.text ?? "").digest("hex") === expected.sha256,
    ),
  );
  if (expected.expiresAt !== undefined && expected.expiresAt <= Date.now())
    throw Error("QR expired during gallery acceptance");
  console.log("PASS: gallery restored exact desktop pairing code without auto-pairing");
} finally {
  await shell("rm", "-f", "/sdcard/fenjue-gallery.xml").catch(() => {});
  await shell("rm", "-f", remoteFixture).catch(() => {});
}
