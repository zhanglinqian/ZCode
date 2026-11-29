import type { TaskChatMessage as ChatMessage } from "@/lib/taskChatMessageTypes.js";
import { shouldExposeE2EStoreBridge } from "@/lib/e2eStoreBridge.js";
import type { IBotsService, IZCodeAgentService, IZCodeTaskService } from "@zcode/services";
import type { TaskListE2EActions } from "@/lib/taskListE2EActions.js";
import { useEffect } from "react";
import type { Locale, PairedDeviceRecord } from "@zcode/shared";

// Vite 注入的 import.meta.env 类型声明
declare global {
  interface ImportMeta {
    env: { PROD: boolean; DEV: boolean; [key: string]: unknown };
  }
}

/**
 * E2E 测试可通过 window.__testActions 调用的操作集合。
 * 仅在非 production 环境下注册，避免泄露到生产。
 */
export interface TestActions extends TaskListE2EActions {
  /** 受控 E2E 输入走真实 Host Bot 服务与 CLI admission，不伪造队列投影。 */
  sendBotMessage: IBotsService["handleInboundMessage"];
  /** 受控材料夹具走真实任务服务、上传与 CLI 队列，不注入 UI row。 */
  submitBotGroupInput: NonNullable<IZCodeTaskService["submitBotGroupInput"]>;
  /** 获取当前主题 */
  getTheme: () => string;
  /** 设置主题 */
  setTheme: (theme: "light" | "dark" | "zai-light" | "zai-dark" | "system") => void;
  /** 获取当前语言，仅供跨语言展示 E2E */
  getLocale: () => Locale;
  /** 设置当前语言，仅供跨语言展示 E2E */
  setLocale: (locale: Locale) => void;
  /** 注入聊天展示用的 mock 消息 */
  setChatMessages: (messages: ChatMessage[]) => void;
  /** 获取当前 mock 消息数量 */
  getChatMessageCount: () => number;
  /** E2E 通过真实 zcodeAgentService 拉取插件 overview */
  getPluginsOverview: IZCodeAgentService["getPluginsOverview"];
  /** E2E 通过真实 zcodeAgentService 添加 marketplace */
  addPluginMarketplace: IZCodeAgentService["addPluginMarketplace"];
  /** E2E 通过真实 zcodeAgentService 刷新 marketplace */
  updatePluginMarketplace: IZCodeAgentService["updatePluginMarketplace"];
  /** E2E 通过真实 zcodeAgentService 安装 marketplace plugin */
  installPlugin: IZCodeAgentService["installPlugin"];
  /** E2E 通过真实 zcodeAgentService 触发插件 discover */
  listPlugins: IZCodeAgentService["listPlugins"];
  /** E2E 通过真实 zcodeAgentService 查询 Workspace/Session Plugin catalog */
  getPluginReferenceCatalog: IZCodeAgentService["getPluginReferenceCatalog"];
  /**
   * 配对设备运行时验证入口（docs/paired-devices §7.4）。只做「调用 + 原样返回」，
   * 不替被测逻辑判定；E2E 与可重复运行时场景据此断言。
   */
  /** 列出本机配对目录里的设备（未经展示层处理）。 */
  listPairedDevicesForTest: () => Promise<PairedDeviceRecord[]>;
  /** 为一台已配对设备确保连接（等价于 remote-projects.connectHost），返回错误文本或 null。 */
  connectPairedDeviceHost: (deviceId: string) => Promise<{ ok: boolean; error: string | null }>;
  /** 经 projectService.readTree({ hostId }) 读对端项目树，原样返回。hostId 由 deviceId 推导。 */
  readPairedDeviceTree: (deviceId: string) => Promise<unknown>;
  /** 读**本机**项目树，原样返回（用于与对端树比对项目 id 是否冲突）。 */
  readLocalProjectTreeForTest: () => Promise<unknown>;
  /** 在**本机**登记一个项目（目录必须存在），供隔离实例构造对端数据。 */
  saveLocalProjectForTest: (rootPath: string) => Promise<{ ok: boolean; error: string | null }>;
  /**
   * 在**本机**创建一个任务记录（provider/model 可选，不发消息），供隔离实例构造对端数据。
   * 返回 taskId 与错误；是否产生可读会话取决于运行时，不在此判定。
   */
  createLocalTaskForTest: (input: {
    workspacePath: string;
    projectId?: string | null;
  }) => Promise<{ ok: boolean; taskId: string | null; error: string | null }>;
  /** 按对端任务的 identity 打开对话；返回打开后的活动任务 id 与是否成功。 */
  openPairedDeviceTask: (input: {
    workspacePath: string;
    workspaceIdentity: string;
    taskId: string;
  }) => Promise<{ ok: boolean; error: string | null }>;
}

declare global {
  interface Window {
    __testActions?: TestActions;
  }
}

/**
 * 将 test actions 注册到 window.__testActions。
 * 仅在 import.meta.env.PROD 为 true 时跳过注册（Vite 环境）。
 */
export function useTestActions(actions: TestActions) {
  useEffect(() => {
    // E2E 的 production renderer 也需要服务入口；只能由专用 bridge 开关打开，避免普通生产包泄露。
    if (import.meta.env.PROD && !shouldExposeE2EStoreBridge()) return;
    window.__testActions = actions;
    return () => {
      actions.releaseTaskMembershipRefreshHold();
      delete window.__testActions;
    };
  }, [actions]);
}
