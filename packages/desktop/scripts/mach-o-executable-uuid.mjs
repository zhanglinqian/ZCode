// macOS 本地网络授权按进程可执行文件的 Mach-O LC_UUID 归因（docs/paired-devices §7.1）。
//
// macOS 26 的 nehelper/UserEventAgent 判定本地网络访问时，先按 PID 找 bundle，再按可执行文件
// 的 LC_UUID 查网络扩展 uuidcache，并以后者为准。Electron 预编译的主程序与 Helper 桩可执行文件
// LC_UUID 是固定值，同机任何同版本 Electron 应用都会撞在一起：焚诀被按官方 ZCode 的身份判定，
// 既不弹授权也不放行。这里把每个可执行文件的 LC_UUID 改写成按 bundleId + 相对路径派生的唯一值。
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

const execFileAsync = promisify(execFile);

const LC_UUID = 0x1b;
const MH_MAGIC = 0xfeedface;
const MH_CIGAM = 0xcefaedfe;
const MH_MAGIC_64 = 0xfeedfacf;
const MH_CIGAM_64 = 0xcffaedfe;
const FAT_MAGIC = 0xcafebabe;
const FAT_CIGAM = 0xbebafeca;
const FAT_ARCH_SIZE = 20;

/** 按 bundleId + 可执行文件相对路径派生 RFC 4122 形状的确定性 UUID（16 字节）。 */
export function deriveMachOUuid(identity) {
  const uuid = createHash("sha256").update(identity).digest().subarray(0, 16);
  uuid[6] = (uuid[6] & 0x0f) | 0x50;
  uuid[8] = (uuid[8] & 0x3f) | 0x80;
  return Buffer.from(uuid);
}

function isMachOMagic(magic) {
  return (
    magic === MH_MAGIC ||
    magic === MH_CIGAM ||
    magic === MH_MAGIC_64 ||
    magic === MH_CIGAM_64 ||
    magic === FAT_MAGIC ||
    magic === FAT_CIGAM
  );
}

export function isMachO(buffer) {
  return buffer.length >= 4 && isMachOMagic(buffer.readUInt32LE(0));
}

// 在 buffer 的 offset 处解析一个 thin Mach-O，覆盖其 LC_UUID；返回是否改动。
function patchThinSlice(buffer, offset, uuid, size = buffer.length) {
  if (size < 28 || offset + size > buffer.length) throw new Error("Invalid Mach-O slice");
  const magic = buffer.readUInt32LE(offset);
  const is64 = magic === MH_MAGIC_64 || magic === MH_CIGAM_64;
  if (!is64 && magic !== MH_MAGIC && magic !== MH_CIGAM) {
    throw new Error(`Unsupported Mach-O magic at offset ${offset}: 0x${magic.toString(16)}`);
  }
  const littleEndian = magic === MH_MAGIC || magic === MH_MAGIC_64;
  const readUInt32 = littleEndian
    ? (position) => buffer.readUInt32LE(position)
    : (position) => buffer.readUInt32BE(position);
  const ncmds = readUInt32(offset + 16);
  let cursor = offset + (is64 ? 32 : 28);
  const end = cursor + readUInt32(offset + 20);
  if (end > offset + size) throw new Error("Invalid Mach-O commands");
  for (let index = 0; index < ncmds; index += 1) {
    const cmd = readUInt32(cursor);
    const cmdsize = readUInt32(cursor + 4);
    if (cmdsize < 8 || cursor + cmdsize > end)
      throw new Error(`Invalid load command size at offset ${cursor}`);
    if (cmd === LC_UUID) {
      if (cmdsize !== 24) throw new Error("Invalid LC_UUID size");
      if (buffer.subarray(cursor + 8, cursor + 24).equals(uuid)) return false;
      uuid.copy(buffer, cursor + 8);
      return true;
    }
    cursor += cmdsize;
  }
  return false;
}

/**
 * 就地改写 thin 或 fat Mach-O 的 LC_UUID；无 LC_UUID 或已是目标值时不变。
 * 返回改动的 slice 数。
 */
export function patchMachOUuidBytes(buffer, identity) {
  const uuid = deriveMachOUuid(identity);
  const magic = buffer.readUInt32BE(0);
  if (magic === FAT_MAGIC || magic === FAT_CIGAM) {
    const readUInt32 =
      magic === FAT_MAGIC
        ? (position) => buffer.readUInt32BE(position)
        : (position) => buffer.readUInt32LE(position);
    const count = readUInt32(4);
    const tableEnd = 8 + count * FAT_ARCH_SIZE;
    if (!count || tableEnd > buffer.length) throw new Error("Invalid fat header");
    let changed = 0;
    for (let index = 0; index < count; index += 1) {
      const archOffset = 8 + index * FAT_ARCH_SIZE;
      const sliceOffset = readUInt32(archOffset + 8);
      if (sliceOffset < tableEnd) throw new Error("Invalid fat slice offset");
      if (patchThinSlice(buffer, sliceOffset, uuid, readUInt32(archOffset + 12))) changed += 1;
    }
    return changed;
  }
  return patchThinSlice(buffer, 0, uuid) ? 1 : 0;
}

async function signAdHoc(executablePath, deep) {
  // 改写 LC_UUID 会让原签名失效；先 ad-hoc 重签，有正式证书时 electron-builder 会在 afterPack 之后再签。
  await execFileAsync("/usr/bin/codesign", [
    // 本地构建关闭了 Builder 签名，主包需同时恢复嵌套 framework 的资源签名。
    ...(deep ? ["--deep"] : []),
    "--force",
    "--sign",
    "-",
    "--preserve-metadata=entitlements,flags,runtime",
    dirname(dirname(dirname(executablePath))),
  ]);
}

async function listMacExecutables(appPath, productName) {
  const macDirs = [join(appPath, "Contents", "MacOS")];
  const frameworksDir = join(appPath, "Contents", "Frameworks");
  const frameworks = await readdir(frameworksDir, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of frameworks) {
    if (
      entry.isDirectory() &&
      entry.name.startsWith(`${productName} Helper`) &&
      entry.name.endsWith(".app")
    ) {
      macDirs.push(join(frameworksDir, entry.name, "Contents", "MacOS"));
    }
  }
  const executables = [];
  for (const dir of macDirs) {
    const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      if (entry.isFile()) executables.push(join(dir, entry.name));
    }
  }
  return executables.reverse();
}

/**
 * 改写 .app 内主程序与各 Helper 可执行文件的 LC_UUID。
 * 返回 [{ path, uuid }]（仅实际改动的文件）。
 */
export async function patchMacExecutableUuids({
  appPath,
  productName,
  bundleId,
  sign = signAdHoc,
  deepSign = false,
}) {
  const patched = [];
  for (const executablePath of await listMacExecutables(appPath, productName)) {
    const buffer = await readFile(executablePath);
    if (!isMachO(buffer)) continue;
    const relativePath = relative(appPath, executablePath).replaceAll("\\", "/");
    if (patchMachOUuidBytes(buffer, `${bundleId}:${relativePath}`) === 0) continue;
    await writeFile(executablePath, buffer);
    await sign(executablePath, deepSign && relativePath.startsWith("Contents/MacOS/"));
    patched.push({
      path: relativePath,
      uuid: deriveMachOUuid(`${bundleId}:${relativePath}`).toString("hex"),
    });
  }
  return patched;
}
