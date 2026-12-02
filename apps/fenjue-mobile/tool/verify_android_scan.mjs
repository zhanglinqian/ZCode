// 相机帧扫码验收：预先给隔离模拟器配置桌面真实二维码图片，不注入扫码结果。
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
const device = process.env.FENJUE_ANDROID_DEVICE ?? "emulator-5556";
if (!device || device.startsWith("-")) throw Error("Invalid Android device serial");
const shell = (...args) =>
  run("/Users/ptteng/Library/Android/sdk/platform-tools/adb", [
    "-s",
    device,
    "shell",
    ...args,
  ]);
function decodeXml(value) {
  return value.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (entity) => {
    const named = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" };
    if (named[entity]) return named[entity];
    const hex = /^&#x([\da-f]+);$/i.exec(entity);
    const decimal = /^&#(\d+);$/.exec(entity);
    const point = hex ? Number.parseInt(hex[1], 16) : decimal ? Number(decimal[1]) : NaN;
    return Number.isInteger(point) && point <= 0x10ffff ? String.fromCodePoint(point) : entity;
  });
}
function nodes(xml) {
  return [...xml.matchAll(/<node\s+([^>]+)>/g)].map((m) =>
    Object.fromEntries([...m[1].matchAll(/([\w-]+)="([^"]*)"/g)].map((a) => [a[1], decodeXml(a[2])])),
  );
}
async function hierarchy() {
  await shell("rm", "-f", "/sdcard/fenjue-scan.xml");
  await shell("uiautomator", "dump", "/sdcard/fenjue-scan.xml");
  const xml = (await shell("cat", "/sdcard/fenjue-scan.xml")).stdout;
  if (!xml.includes("<hierarchy")) throw Error("Fresh UI hierarchy absent");
  return nodes(xml);
}
async function waitFor(predicate) {
  const until = Date.now() + 90000;
  while (Date.now() < until) {
    try {
      const current = await hierarchy();
      if (predicate(current)) return current;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw Error("Scanner UI condition failed");
}
async function tap(node) {
  if (!node) throw Error("Scanner UI node absent");
  const [x1, y1, x2, y2] = node.bounds.match(/\d+/g).map(Number);
  await shell("input", "tap", String((x1 + x2) >> 1), String((y1 + y2) >> 1));
}
const fields = (current) => current.filter((n) => n.class === "android.widget.EditText");
try {
  let current = await waitFor((current) => fields(current).length === 3);
  await tap(current.find((n) => n["content-desc"] === "清空配对码"));
  current = await waitFor((current) => fields(current).length === 3 && !fields(current)[2].text);
  await tap(current.find((n) => n["content-desc"] === "扫码配对"));
  await waitFor((current) =>
    fields(current).some(
      (n) => createHash("sha256").update(n.text).digest("hex") === expected.sha256,
    ),
  );
  if (expected.expiresAt <= Date.now()) throw Error("QR expired during camera acceptance");
  console.log("PASS: camera restored exact desktop pairing code without auto-pairing");
} finally {
  await shell("rm", "-f", "/sdcard/fenjue-scan.xml").catch(() => {});
}
