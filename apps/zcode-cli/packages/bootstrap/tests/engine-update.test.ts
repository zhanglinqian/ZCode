import { describe, expect, it } from "vitest";
import {
  codexManagementParamsSchema,
  codexManagementResultSchema,
} from "@zcode/shared/zcode-protocol-v4";
import { checkEngineUpdate } from "../src/engine-update.js";

const latest = (version: string, mirrorOnly = false) => async () => ({ version, mirrorOnly });

describe("engineUpdateCheck protocol", () => {
  it("parses check request and engineUpdate result", () => {
    expect(codexManagementParamsSchema.parse({ action: "engineUpdateCheck", engine: "dsh" })).toEqual(
      { action: "engineUpdateCheck", engine: "dsh" },
    );
    const result = codexManagementResultSchema.parse({
      kind: "engineUpdate",
      engine: "workbuddy",
      current: "2.191.6",
      latest: "2.192.0",
      status: "update",
      checkedAt: 1,
      updatable: true,
    });
    expect(result).toMatchObject({ kind: "engineUpdate", status: "update", updatable: true });
  });
});

describe("checkEngineUpdate", () => {
  it("DSH reports newer official version but keeps snapshot boundary", async () => {
    const result = await checkEngineUpdate("dsh", {
      readDshStatus: async () =>
        ({ state: "installed", version: "0.3.0-rc.4" }) as never,
      readLatestVersion: latest("0.4.0-rc.1"),
    });
    expect(result).toMatchObject({
      kind: "engineUpdate",
      engine: "dsh",
      current: "0.3.0-rc.4",
      latest: "0.4.0-rc.1",
      status: "update",
      updatable: false,
      note: "snapshot",
    });
    expect(codexManagementResultSchema.parse(result).kind).toBe("engineUpdate");
  });

  it("DSH is up to date when official latest matches installed version", async () => {
    const result = await checkEngineUpdate("dsh", {
      readDshStatus: async () =>
        ({ state: "installed", version: "0.3.0-rc.5" }) as never,
      readLatestVersion: latest("0.3.0-rc.5", true),
    });
    expect(result).toMatchObject({
      kind: "engineUpdate",
      status: "current",
      mirrorOnly: true,
      updatable: false,
    });
    if (result.kind === "engineUpdate") expect(result.note).toBeUndefined();
  });

  it("DSH missing runtime reports runtime error", async () => {
    const result = await checkEngineUpdate("dsh", {
      readDshStatus: async () => ({ state: "missing" }) as never,
      readLatestVersion: latest("0.4.0-rc.1"),
    });
    expect(result).toEqual({ kind: "error", reason: "runtime" });
  });

  it("registry failure reports registry error", async () => {
    const result = await checkEngineUpdate("dsh", {
      readDshStatus: async () =>
        ({ state: "installed", version: "0.3.0-rc.4" }) as never,
      readLatestVersion: async () => {
        throw new Error("offline");
      },
    });
    expect(result).toEqual({ kind: "error", reason: "registry" });
  });

  it("WorkBuddy managed install can update; external install only hints", async () => {
    const managed = await checkEngineUpdate("workbuddy", {
      workbuddyStatus: async () =>
        ({ state: "installed", source: "managed", cliVersion: "2.191.6" }) as never,
      readLatestVersion: latest("2.192.0"),
      workbuddyNodeReady: async () => true,
    });
    expect(managed).toMatchObject({
      kind: "engineUpdate",
      engine: "workbuddy",
      current: "2.191.6",
      latest: "2.192.0",
      status: "update",
      updatable: true,
    });
    if (managed.kind === "engineUpdate") expect(managed.note).toBeUndefined();

    const external = await checkEngineUpdate("workbuddy", {
      workbuddyStatus: async () =>
        ({ state: "installed", source: "app", cliVersion: "2.147.0" }) as never,
      readLatestVersion: latest("2.192.0"),
      workbuddyNodeReady: async () => true,
    });
    expect(external).toMatchObject({
      kind: "engineUpdate",
      status: "update",
      updatable: false,
      note: "unmanaged",
    });

    const nodeMissing = await checkEngineUpdate("workbuddy", {
      workbuddyStatus: async () =>
        ({ state: "installed", source: "managed", cliVersion: "2.191.6" }) as never,
      readLatestVersion: latest("2.192.0"),
      workbuddyNodeReady: async () => false,
    });
    expect(nodeMissing).toMatchObject({ updatable: false, note: "node" });
  });

  it("MiniMax managed install can update; PATH install only hints", async () => {
    const managed = await checkEngineUpdate("minimax", {
      minimaxStatus: async () =>
        ({ state: "installed", source: "managed", cliVersion: "0.9.1" }) as never,
      readLatestVersion: latest("0.9.2"),
      minimaxNodeReady: async () => true,
    });
    expect(managed).toMatchObject({
      kind: "engineUpdate",
      engine: "minimax",
      status: "update",
      updatable: true,
    });

    const external = await checkEngineUpdate("minimax", {
      minimaxStatus: async () =>
        ({ state: "installed", source: "path", cliVersion: "0.9.1" }) as never,
      readLatestVersion: latest("0.9.2"),
      minimaxNodeReady: async () => true,
    });
    expect(external).toMatchObject({ updatable: false, note: "unmanaged" });
  });

  it("Codex maps existing check result to engineUpdate", async () => {
    const result = await checkEngineUpdate("codex", {
      readCodexVersion: async () =>
        ({
          kind: "version",
          version: "0.179.0",
          generation: 1,
          source: "managed",
          release: { version: "0.180.0", status: "update", checkedAt: 42 },
        }) as never,
    });
    expect(result).toMatchObject({
      kind: "engineUpdate",
      engine: "codex",
      current: "0.179.0",
      latest: "0.180.0",
      status: "update",
      checkedAt: 42,
      updatable: true,
    });
  });
});
