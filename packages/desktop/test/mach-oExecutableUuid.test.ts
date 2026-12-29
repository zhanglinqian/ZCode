import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deriveMachOUuid,
  isMachO,
  patchMachOUuidBytes,
  patchMacExecutableUuids,
} from "../scripts/mach-o-executable-uuid.mjs";

const tempRoots: string[] = [];
afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

// 构造最小 thin Mach-O：头 + LC_SEGMENT 占位 + LC_UUID。
function thinMachO(options: { is64?: boolean; bigEndian?: boolean; includeUuid?: boolean } = {}) {
  const is64 = options.is64 ?? true;
  const bigEndian = options.bigEndian ?? false;
  const includeUuid = options.includeUuid ?? true;
  const headerSize = is64 ? 32 : 28;
  const segmentSize = 8;
  const uuidSize = includeUuid ? 24 : 0;
  const buffer = Buffer.alloc(headerSize + segmentSize + uuidSize);
  const write = bigEndian
    ? (value: number, position: number) => buffer.writeUInt32BE(value, position)
    : (value: number, position: number) => buffer.writeUInt32LE(value, position);
  write(is64 ? 0xfeedfacf : 0xfeedface, 0);
  write(includeUuid ? 2 : 1, 16);
  write(segmentSize + uuidSize, 20);
  write(1, headerSize); // LC_SEGMENT 占位
  write(segmentSize, headerSize + 4);
  if (includeUuid) {
    const uuidOffset = headerSize + segmentSize;
    write(0x1b, uuidOffset);
    write(24, uuidOffset + 4);
    buffer.fill(0xaa, uuidOffset + 8, uuidOffset + 24);
  }
  return { buffer, uuidStart: headerSize + segmentSize + 8 };
}

function fatMachO() {
  const first = thinMachO();
  const second = thinMachO({ is64: false });
  const tableSize = 8 + 2 * 20;
  const buffer = Buffer.alloc(tableSize + first.buffer.length + second.buffer.length);
  buffer.writeUInt32BE(0xcafebabe, 0);
  buffer.writeUInt32BE(2, 4);
  buffer.writeUInt32BE(tableSize, 8 + 8);
  buffer.writeUInt32BE(first.buffer.length, 8 + 12);
  const secondOffset = tableSize + first.buffer.length;
  buffer.writeUInt32BE(secondOffset, 28 + 8);
  buffer.writeUInt32BE(second.buffer.length, 28 + 12);
  first.buffer.copy(buffer, tableSize);
  second.buffer.copy(buffer, secondOffset);
  return {
    buffer,
    firstUuid: tableSize + first.uuidStart,
    secondUuid: secondOffset + second.uuidStart,
  };
}

describe("deriveMachOUuid", () => {
  it("同一身份稳定，不同 bundleId 或相对路径互异，符合 RFC 4122 位布局", () => {
    const identity = "dev.fenjue.app:Contents/MacOS/Fen Jue";
    const uuid = deriveMachOUuid(identity);
    expect(uuid).toHaveLength(16);
    expect(uuid).toEqual(deriveMachOUuid(identity));
    expect(uuid).not.toEqual(deriveMachOUuid("dev.zcode.app:Contents/MacOS/ZCode"));
    expect(uuid).not.toEqual(deriveMachOUuid(`${identity} Helper`));
    expect(uuid[6] & 0xf0).toBe(0x50);
    expect(uuid[8] & 0xc0).toBe(0x80);
  });
});

describe("patchMachOUuidBytes", () => {
  it.each([
    { is64: true, bigEndian: false },
    { is64: false, bigEndian: false },
    { is64: true, bigEndian: true },
  ])("thin Mach-O 只改 LC_UUID 的 16 字节、幂等（%o）", (options) => {
    const { buffer, uuidStart } = thinMachO(options);
    const original = Buffer.from(buffer);
    expect(isMachO(buffer)).toBe(true);
    expect(patchMachOUuidBytes(buffer, "identity")).toBe(1);
    expect(buffer.subarray(0, uuidStart)).toEqual(original.subarray(0, uuidStart));
    expect(buffer.subarray(uuidStart, uuidStart + 16)).toEqual(deriveMachOUuid("identity"));
    expect(buffer.subarray(uuidStart + 16)).toEqual(original.subarray(uuidStart + 16));
    expect(patchMachOUuidBytes(buffer, "identity")).toBe(0);
  });

  it("fat Mach-O 逐 slice 改写，架构表和头不变", () => {
    const { buffer, firstUuid, secondUuid } = fatMachO();
    const original = Buffer.from(buffer);
    expect(isMachO(buffer)).toBe(true);
    expect(patchMachOUuidBytes(buffer, "fat")).toBe(2);
    const uuid = deriveMachOUuid("fat");
    expect(buffer.subarray(firstUuid, firstUuid + 16)).toEqual(uuid);
    expect(buffer.subarray(secondUuid, secondUuid + 16)).toEqual(uuid);
    expect(buffer.subarray(0, firstUuid)).toEqual(original.subarray(0, firstUuid));
    expect(buffer.subarray(firstUuid + 16, secondUuid)).toEqual(
      original.subarray(firstUuid + 16, secondUuid),
    );
    expect(patchMachOUuidBytes(buffer, "fat")).toBe(0);
  });

  it("没有 LC_UUID 的 thin Mach-O 保持原样", () => {
    const { buffer } = thinMachO({ includeUuid: false });
    const original = Buffer.from(buffer);
    expect(patchMachOUuidBytes(buffer, "no-uuid")).toBe(0);
    expect(buffer).toEqual(original);
  });

  it("普通文本不是 Mach-O", () => {
    expect(isMachO(Buffer.from("#!/bin/sh"))).toBe(false);
    expect(isMachO(Buffer.alloc(0))).toBe(false);
  });
});

describe("patchMacExecutableUuids", () => {
  it("只改主程序与 Helper 的 Mach-O，改后签名，二次执行幂等", async () => {
    const root = await mkdtemp(join(tmpdir(), "mach-o-uuid-"));
    tempRoots.push(root);
    const appPath = join(root, "Fen Jue.app");
    const mainPath = join(appPath, "Contents", "MacOS", "Fen Jue");
    const helperPath = join(
      appPath,
      "Contents",
      "Frameworks",
      "Fen Jue Helper (GPU).app",
      "Contents",
      "MacOS",
      "Fen Jue Helper (GPU)",
    );
    const { buffer, uuidStart } = thinMachO();
    await mkdir(join(appPath, "Contents", "MacOS"), { recursive: true });
    await mkdir(join(helperPath, ".."), { recursive: true });
    await writeFile(mainPath, buffer);
    await writeFile(helperPath, buffer);
    await writeFile(join(appPath, "Contents", "MacOS", "text"), "not mach-o");
    const sign = vi.fn(async (_path: string) => {});
    const input = { appPath, productName: "Fen Jue", bundleId: "dev.fenjue.app", sign };
    const patched = await patchMacExecutableUuids(input);
    expect(patched).toHaveLength(2);
    expect(sign).toHaveBeenCalledTimes(2);
    const main = await readFile(mainPath);
    const helper = await readFile(helperPath);
    expect(main.subarray(uuidStart, uuidStart + 16)).toEqual(
      deriveMachOUuid("dev.fenjue.app:Contents/MacOS/Fen Jue"),
    );
    expect(helper.subarray(uuidStart, uuidStart + 16)).not.toEqual(
      main.subarray(uuidStart, uuidStart + 16),
    );
    expect(await patchMacExecutableUuids(input)).toEqual([]);
    expect(sign).toHaveBeenCalledTimes(2);
  });
});
