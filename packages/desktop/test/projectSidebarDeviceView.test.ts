import { describe, expect, it } from "vitest";
import { selectDeviceView } from "@zcode/ui/project-sidebar-view";

/**
 * 侧栏设备视图（docs/paired-devices §3.6）。
 *
 * 不变量：
 * - 未选设备（本机视图）= 本机 + Source 主机（WSL / SSH / Docker）的项目与任务。
 *   Source 主机不进设备切换器（切换器只有本机 + 配对设备），原实现严格只留 local，
 *   WSL 项目被读取后在发布层整体丢弃，侧栏永远看不到（4.0.7–4.2.2）。
 * - 选中配对设备时只看那台，Source 主机与本机都隐藏。
 */

const PAIRED_DEVICE_ID = "f401da6288b3fcb94c4103f3dc3849be";
const PAIRED_HOST_ID = `remote:server:paired-device-${PAIRED_DEVICE_ID}`;
const WSL_HOST_ID = "remote:server:11111111-2222-3333-4444-555555555555";

type TreeRow = { id: string; hostId: string };
type TreeInput = { projects: TreeRow[]; tasks: TreeRow[] };

function tree(): TreeInput {
  return {
    projects: [
      { id: "p-local", hostId: "local", name: "本地项目", roots: [], pinned: false, deleted: false, position: 0, createdAt: 0, updatedAt: 0 },
      { id: "p-wsl", hostId: WSL_HOST_ID, name: "WSL 项目", roots: [], pinned: false, deleted: false, position: 1, createdAt: 0, updatedAt: 0 },
      { id: "p-paired", hostId: PAIRED_HOST_ID, name: "对端项目", roots: [], pinned: false, deleted: false, position: 2, createdAt: 0, updatedAt: 0 },
    ],
    tasks: [
      { id: "t-local", hostId: "local" } as never,
      { id: "t-wsl", hostId: WSL_HOST_ID } as never,
      { id: "t-paired", hostId: PAIRED_HOST_ID } as never,
    ],
  } as unknown as Parameters<typeof selectDeviceView>[0];
}

function directory(hosts: { id: string; target?: unknown }[]) {
  return { hosts } as never;
}

describe("侧栏设备视图", () => {
  it("未选设备：本机视图包含本机与 Source 主机（WSL）的项目与任务", () => {
    const view = selectDeviceView(
      tree(),
      null,
      directory([
        { id: WSL_HOST_ID, target: { kind: "wsl", distro: "Ubuntu" } },
        {
          id: PAIRED_HOST_ID,
          target: { kind: "server", url: "paired-device://f401da6288b3fcb94c4103f3dc3849be@10.0.0.1:47310" },
        },
      ]),
    );
    expect(view.projects.map((p) => p.id)).toEqual(["p-local", "p-wsl"]);
    expect(view.tasks.map((t) => (t as { id: string }).id)).toEqual(["t-local", "t-wsl"]);
  });

  it("选中配对设备：只看那台，本机与 Source 主机都隐藏", () => {
    const view = selectDeviceView(
      tree(),
      PAIRED_HOST_ID,
      directory([
        { id: WSL_HOST_ID, target: { kind: "wsl", distro: "Ubuntu" } },
        {
          id: PAIRED_HOST_ID,
          target: { kind: "server", url: "paired-device://f401da6288b3fcb94c4103f3dc3849be@10.0.0.1:47310" },
        },
      ]),
    );
    expect(view.projects.map((p) => p.id)).toEqual(["p-paired"]);
    expect(view.tasks.map((t) => (t as { id: string }).id)).toEqual(["t-paired"]);
  });

  it("未选设备且没有目录信息时退化为只显示本机（不抛错）", () => {
    const view = selectDeviceView(tree(), null);
    expect(view.projects.map((p) => p.id)).toEqual(["p-local"]);
  });
});
