import { z } from "zod";
import { ZCODE_VERSION } from "../version.js";
import {
  isSourceServerProductId,
  LEGACY_SOURCE_SERVER_PRODUCT_ID,
  ZCODE_PRODUCT_ID,
  type SourceServerProductId,
} from "./product.js";

declare const __ZCODE_MIN_COMPATIBLE_VERSION__: string;

export const ZCODE_MIN_COMPATIBLE_VERSION =
  typeof __ZCODE_MIN_COMPATIBLE_VERSION__ !== "undefined"
    ? __ZCODE_MIN_COMPATIBLE_VERSION__
    : ZCODE_VERSION;

/**
 * 远端服务支持设备卡停止 / 重启合同（`zcode stop --wait` 等，RDLC-01）的首个版本，桌面端据此做版本门禁。
 * 取首个包含本合同的正式版 3.17.0。不提升最低兼容版本。
 *
 * Bug 原因：曾先后取 3.16.2（根版本占位）和 3.16.3（假设下一次发版包含本合同）。实际 v3.16.3 从 release 分支发布、
 * 不含本合同，两次都等于已发布、不支持本合同的版本：旧 CLI 把 `stop --wait` 当成 ack 型 stop、把 `restart` 当成只换 Core，
 * 桌面端收不到最终状态而报失败，但远端已执行停止或换 Core。
 * 只看版本号区分不开开发中与已发布的同号版本，因此取实际首发版本；根版本升到 3.17.0 前开发构建也会显示禁用。
 */
export const SOURCE_SERVER_LIFECYCLE_CONTROL_MIN_VERSION = "3.17.0";

/**
 * `productId` 为 optional：旧端（官方 4.2.0 及更早、焚诀 4.2.1 首版）的清单没有该字段，
 * 输入 schema 必须能解析它们，否则握手直接失败而不是给出明确的产品不匹配提示。
 * 缺失时按官方产品处理——只有焚诀端会据此拒绝（见 evaluateSourceServerCompatibility）。
 */
export const compatibilityManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    productVersion: z.string().trim().min(1),
    minCompatibleVersion: z.string().trim().min(1),
    productId: z
      .string()
      .trim()
      .min(1)
      .refine(isSourceServerProductId, "Unknown Source Server productId")
      .optional(),
  })
  .strict();

export type CompatibilityManifest = z.infer<typeof compatibilityManifestSchema>;

export function createCompatibilityManifest(
  productVersion = ZCODE_VERSION,
  minCompatibleVersion = ZCODE_MIN_COMPATIBLE_VERSION,
  productId: SourceServerProductId = ZCODE_PRODUCT_ID,
): CompatibilityManifest {
  return compatibilityManifestSchema.parse({
    schemaVersion: 1,
    productVersion,
    minCompatibleVersion,
    productId,
  });
}

export const ZCODE_COMPATIBILITY_MANIFEST = Object.freeze(createCompatibilityManifest());

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseVersion(value: string): ParsedVersion {
  const match = value
    .trim()
    .match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u);
  if (!match) throw new Error(`Invalid compatibility version: ${value}`);
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4]?.split(".") ?? [],
  };
}

function compareIdentifier(left: string, right: string): number {
  const leftNumeric = /^\d+$/u.test(left);
  const rightNumeric = /^\d+$/u.test(right);
  if (leftNumeric && rightNumeric) return Number(left) - Number(right);
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  return left.localeCompare(right);
}

export function compareCompatibilityVersions(left: string, right: string): number {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (const key of ["major", "minor", "patch"] as const) {
    if (a[key] !== b[key]) return a[key] - b[key];
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length === 0 ? 1 : -1;
  }
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftIdentifier = a.prerelease[index];
    const rightIdentifier = b.prerelease[index];
    if (leftIdentifier === undefined || rightIdentifier === undefined) {
      return leftIdentifier === rightIdentifier ? 0 : leftIdentifier === undefined ? -1 : 1;
    }
    const comparison = compareIdentifier(leftIdentifier, rightIdentifier);
    if (comparison !== 0) return comparison;
  }
  return 0;
}

export interface SourceServerCompatibilityResult {
  compatible: boolean;
  updateAvailable: boolean;
  newerEndpoint: "controller" | "server" | "equal";
  upgradeTarget?: "controller" | "server";
  newerVersion: string;
  olderVersion: string;
  requiredMinimumVersion: string;
  /**
   * 产品不匹配（含「对端缺失 productId 且本端是焚诀」）。与版本不兼容分开：产品不同不能走
   * 升级引导——升级对端版本解决不了归属问题，应提示安装本产品的独立远端服务。
   */
  productMismatch?: {
    controller: SourceServerProductId;
    server: SourceServerProductId;
    /** 对端清单里没有 productId 字段（按官方处理）。 */
    serverProductMissing: boolean;
  };
}

/** 对端清单缺 productId 时：官方端接受（按官方处理），焚诀端 fail-closed。 */
export function isServerProductAccepted(
  controller: SourceServerProductId,
  server: SourceServerProductId | undefined,
): boolean {
  const resolved = server ?? LEGACY_SOURCE_SERVER_PRODUCT_ID;
  if (resolved !== controller) return false;
  if (server === undefined) return controller === LEGACY_SOURCE_SERVER_PRODUCT_ID;
  return true;
}

export function evaluateSourceServerCompatibility(
  controller: CompatibilityManifest,
  server: CompatibilityManifest,
): SourceServerCompatibilityResult {
  const controllerProduct = controller.productId ?? LEGACY_SOURCE_SERVER_PRODUCT_ID;
  const serverProductMissing = server.productId === undefined;
  if (!isServerProductAccepted(controllerProduct, server.productId)) {
    // 产品不同：版本比较没有意义。仍填满版本字段，便于 UI 展示两端版本；不设 upgradeTarget。
    const comparison = compareCompatibilityVersions(controller.productVersion, server.productVersion);
    const newerEndpoint = comparison > 0 ? "controller" : comparison < 0 ? "server" : "equal";
    const newer = comparison >= 0 ? controller : server;
    const older = comparison >= 0 ? server : controller;
    return {
      compatible: false,
      updateAvailable: false,
      newerEndpoint,
      productMismatch: {
        controller: controllerProduct,
        server: server.productId ?? LEGACY_SOURCE_SERVER_PRODUCT_ID,
        serverProductMissing,
      },
      newerVersion: newer.productVersion,
      olderVersion: older.productVersion,
      requiredMinimumVersion: newer.minCompatibleVersion,
    };
  }
  const comparison = compareCompatibilityVersions(controller.productVersion, server.productVersion);
  const newerEndpoint = comparison > 0 ? "controller" : comparison < 0 ? "server" : "equal";
  const newer = comparison >= 0 ? controller : server;
  const older = comparison >= 0 ? server : controller;
  const compatible =
    compareCompatibilityVersions(older.productVersion, newer.minCompatibleVersion) >= 0;
  return {
    compatible,
    updateAvailable: comparison !== 0,
    newerEndpoint,
    ...(!compatible
      ? { upgradeTarget: comparison >= 0 ? ("server" as const) : ("controller" as const) }
      : {}),
    newerVersion: newer.productVersion,
    olderVersion: older.productVersion,
    requiredMinimumVersion: newer.minCompatibleVersion,
  };
}
