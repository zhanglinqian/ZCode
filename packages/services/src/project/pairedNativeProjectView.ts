import {
  PAIRED_DEVICE_SERVER_ID_PREFIX,
  type PairedDeviceId,
} from "@zcode/shared/paired-devices";
import type {
  IProjectService,
  ProjectTree,
  VirtualProject,
} from "#src/project/contract.js";

/**
 * 配对桌面原生项目行的控制端视图（docs/paired-devices §3.6、project CONTRACT 2027-01-01）。
 *
 * 对端项目库合法返回 hostId: "local"；控制端必须在项目路由的读取边界统一重写为控制端设备
 * hostId，而不是让每个消费者自行比较。2026-12-31 真机：配对设备新建任务的归属复检直接拿
 * 目标端原始行与控制端 hostId 严格比较，正常项目被误报 `project.not-found`（§9 设备页过滤
 * 是同一类错误）。适配层是唯一转换点；侧栏 mergeProjectTrees 的既有重写成为幂等兜底。
 * 写入路径不重写；配对 WSL 保留 Ubuntu Source 身份，不走本适配。
 */

/** 目标端项目库的本机行 hostId；只有该值允许被重写。 */
const TARGET_LOCAL_HOST_ID = "local";

/** 该 serverId 是否为配对桌面原生路由（配对 WSL 保留 UUID serverId，不匹配）。 */
export function isPairedDeviceServerId(
  serverId: string,
): serverId is `paired-device-${PairedDeviceId}` {
  return serverId.startsWith(PAIRED_DEVICE_SERVER_ID_PREFIX);
}

function rebaseRowHostId<T extends { hostId: string }>(row: T, hostId: string): T {
  if (row.hostId === hostId) return row;
  if (row.hostId !== TARGET_LOCAL_HOST_ID) throw new Error("project.source-identity-invalid");
  return { ...row, hostId };
}

/**
 * 把配对桌面原生项目服务的读取结果重写为控制端视图。只包 `readProjects` / `readTree`；
 * 必须包在 `bindRemoteProjectIdentities` 之外，保留其登记的 workspaceIdentity 字段。
 */
export function rebasePairedNativeProjectService(
  service: IProjectService,
  hostId: string,
): IProjectService {
  return {
    ...service,
    async readProjects(params) {
      const projects = await service.readProjects(params);
      return projects.map((project: VirtualProject) => rebaseRowHostId(project, hostId));
    },
    async readTree(params) {
      const tree: ProjectTree = await service.readTree(params);
      return {
        ...tree,
        projects: tree.projects.map((project) => rebaseRowHostId(project, hostId)),
        tasks: tree.tasks.map((task) => rebaseRowHostId(task, hostId)),
        ...(tree.deletedTasks
          ? { deletedTasks: tree.deletedTasks.map((task) => rebaseRowHostId(task, hostId)) }
          : {}),
      };
    },
  };
}
