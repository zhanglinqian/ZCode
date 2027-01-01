import { describe, expect, it, vi } from "vitest";
import type { IProjectService } from "@zcode/services";
import { isPairedDeviceServerId, rebasePairedNativeProjectService } from "../src/project/pairedNativeProjectView.js";

/**
 * 配对桌面原生项目行的控制端视图（docs/paired-devices §3.6、project CONTRACT 2027-01-01）。
 *
 * 不变量：
 * - `readProjects` / `readTree` 返回行的 hostId 已是控制端设备 hostId；raw `local` 重写，
 *   已是控制端 hostId 的行原样返回（不克隆），其他源身份报 `project.source-identity-invalid`。
 * - 项目、任务与已删除任务同步重写，行上其余字段（含 workspaceIdentity）保留。
 * - 写入路径（saveProject 等）不重写；参数与返回值原样透传。
 * - `isPairedDeviceServerId` 只匹配 `paired-device-` 前缀；配对 WSL 的 UUID serverId 不匹配。
 */

const HOST_ID = "remote:server:paired-device-f401da6288b3fcb94c4103f3dc3849be";

function makeProject(hostId: string, id = "p1") {
  return {
    id,
    hostId,
    name: "ZCode",
    nameOverridden: false,
    roots: [{ rootPath: "E:/x", position: 0, isPrimary: true }],
    position: 0,
    pinned: false,
    deleted: false,
    createdAt: 0,
    updatedAt: 0,
  };
}

function makeTask(hostId: string, taskId = "t1") {
  return {
    taskId,
    workspacePath: "E:/x",
    workspaceIdentity: `${HOST_ID}:E:/x`,
    projectId: "p1",
    hostId,
    pinned: false,
    archived: false,
  };
}

function makeService(overrides: Partial<IProjectService> = {}): IProjectService {
  return {
    readProjects: vi.fn(async () => [makeProject("local")]),
    readTree: vi.fn(async () => ({
      projects: [makeProject("local")],
      tasks: [makeTask("local")],
      deletedTasks: [makeTask("local", "t0")],
    })),
    saveProject: vi.fn(async () => makeProject("local")),
    ...overrides,
  } as unknown as IProjectService;
}

describe("配对原生项目行的控制端视图", () => {
  it("readProjects / readTree 把 raw local 行重写为控制端 hostId，其余字段保留", async () => {
    const base = makeService();
    const service = rebasePairedNativeProjectService(base, HOST_ID);

    const [project] = await service.readProjects({ includeDeleted: true });
    expect(project).toMatchObject({ id: "p1", hostId: HOST_ID, name: "ZCode" });
    expect(base.readProjects).toHaveBeenCalledWith({ includeDeleted: true });

    const tree = await service.readTree({ includeDeletedTasks: true });
    expect(tree.projects[0]).toMatchObject({ hostId: HOST_ID });
    expect(tree.tasks[0]).toMatchObject({ hostId: HOST_ID, workspaceIdentity: `${HOST_ID}:E:/x` });
    expect(tree.deletedTasks?.[0]).toMatchObject({ hostId: HOST_ID, taskId: "t0" });
  });

  it("控制端 hostId 的行原样返回，不产生克隆", async () => {
    const rebased = makeProject(HOST_ID);
    const service = rebasePairedNativeProjectService(
      makeService({ readProjects: vi.fn(async () => [rebased]) }),
      HOST_ID,
    );
    const [project] = await service.readProjects();
    expect(project).toBe(rebased);
  });

  it("意外源身份报 project.source-identity-invalid，不静默重写", async () => {
    const service = rebasePairedNativeProjectService(
      makeService({ readProjects: vi.fn(async () => [makeProject("remote:server:other-host")]) }),
      HOST_ID,
    );
    await expect(service.readProjects()).rejects.toThrow("project.source-identity-invalid");
  });

  it("写入路径不重写：saveProject 的输入与返回值原样透传", async () => {
    const saveProject = vi.fn(async () => makeProject("local"));
    const service = rebasePairedNativeProjectService(makeService({ saveProject }), HOST_ID);
    const input = { id: "p1", name: "ZCode" };
    await expect(service.saveProject(input)).resolves.toMatchObject({ hostId: "local" });
    expect(saveProject).toHaveBeenCalledWith(input);
  });

  it("isPairedDeviceServerId 只匹配配对桌面 serverId，配对 WSL 的 UUID 不匹配", () => {
    expect(isPairedDeviceServerId("paired-device-f401da6288b3fcb94c4103f3dc3849be")).toBe(true);
    expect(isPairedDeviceServerId("11111111-2222-3333-4444-555555555555")).toBe(false);
  });
});
