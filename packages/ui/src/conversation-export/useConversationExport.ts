// 「导出为 Markdown」的 React 入口。渲染期只确定「能不能导出」和文案；
// workspace 连接在**点击时**解析——右键哪个任务是点击时才知道的，解析规则不在 hook 里跑。
import { useCallback, useMemo } from "react";
import type { Locale } from "@zcode/shared";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { toast } from "@/components/ui/toast.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import {
  resolveWorkspaceServiceIsRemoteTarget,
  resolveWorkspaceServicesForTarget,
} from "@/hooks/useWorkspaceServices.js";
import { resolveRemoteWorkspaceSessionIdForTarget } from "@/hooks/useResolvedRemoteWorkspaceSessionId.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab, type TabStore } from "@/store/tabStore.js";
import { acquireWorkspaceConnection } from "@/v4/workspaceConnectionRegistry.js";
import type { IServiceAccessor } from "@zcode/services";
import { collectExportLabels } from "./exportLabels.js";
import { runConversationExport } from "./saveConversationExport.js";
import type { ConversationExportScope } from "./collectConversationExport.js";

export interface ConversationExportTarget {
  sessionId: string;
  title: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

export interface UseConversationExportInput {
  intl: IntlInstance;
  locale: Locale;
  /** 当前 context 的 services（本地 tab = base services；远端 tab = 该远端 host）。 */
  services: IServiceAccessor;
}

/**
 * 解析目标 workspace 对应的 services 与远端 session。与 useWorkspaceServicesResolution 同一套
 * 判定（三个导出的纯函数），只是 state 改为点击时从 store 快照读取。
 * rpcReady=false 表示远端连接尚未建立（remote-waiting）：此时不能发起，也不能回落到本机 host。
 * tabStore 由调用方在渲染期经 useTabStoreApi() 取得（它是 context-bound 的，没有 getState）。
 */
export function resolveConversationExportServices(
  target: ConversationExportTarget,
  currentContextServices: IServiceAccessor,
  tabStore: TabStore,
): {
  services: IServiceAccessor;
  remoteSessionId: string | null;
  rpcReady: boolean;
} {
  const remoteSessionState = useRemoteWorkspaceSessionStore.getState();
  const tabState = tabStore.getState();
  const activeTabId = tabState.activeTabId;
  const activeTabCandidate = activeTabId
    ? tabState.tabs.find((tab) => tab.id === activeTabId)
    : undefined;
  const activeTab =
    activeTabCandidate && isWorkspaceTab(activeTabCandidate) ? activeTabCandidate : null;
  const remoteSessionId = resolveRemoteWorkspaceSessionIdForTarget({
    workspacePath: target.workspacePath,
    preferredRemoteSessionId: target.remoteSessionId,
    workspaceIdentity: target.workspaceIdentity,
    activeTab,
    state: remoteSessionState,
  });
  const isRemoteTarget = resolveWorkspaceServiceIsRemoteTarget({
    workspacePath: target.workspacePath,
    workspaceIdentity: target.workspaceIdentity,
    preferredRemoteSessionId: target.remoteSessionId,
    activeWorkspacePath: tabState.activeWorkspacePath,
    activeWorkspaceIdentity: tabState.activeWorkspaceIdentity,
    activeTab,
    workspaceTabs: tabState.tabs.filter(isWorkspaceTab),
  });
  const services = resolveWorkspaceServicesForTarget({
    currentContextServices,
    resolvedRemoteSessionId: remoteSessionId,
    baseServices: remoteSessionState.baseServices,
    sessionsById: remoteSessionState.sessionsById,
    isRemoteTarget,
  });
  return {
    services,
    remoteSessionId,
    rpcReady: !isRemoteTarget || remoteSessionId !== null,
  };
}

/**
 * 仅桌面端可用，判据是平台能力而不是平台名：
 *   - canOpenLocalFiles：本机文件能力（Web 与手机远控为 false）
 *   - exportFileBegin/Chunk/Commit/Abort：分块写入事务（旧 preload 下不存在）
 * 两者都满足才返回回调，否则返回 null——调用方据此不渲染菜单项。
 */
export function useConversationExport({
  intl,
  locale,
  services,
}: UseConversationExportInput) {
  const platform = usePlatform();
  const tabStore = useTabStoreApi();
  // 文案对象随 intl / locale 稳定：它进了下面 useCallback 的依赖，不能每次渲染都换引用，
  // 否则任务列表里每一行的 memo 都会因为回调变化而失效。
  const labels = useMemo(() => collectExportLabels(intl, locale), [intl, locale]);
  const showItemInFileManager = platform.showItemInFileManager;
  const {
    exportFileBegin,
    exportFileChunk,
    exportFileCommit,
    exportFileAbort,
  } = platform;

  // 平台能力不满足时为 null：调用方据此不渲染菜单项（Web / 手机远控 / 旧 preload）。
  const exportMarkdown = useCallback(
    (target: ConversationExportTarget): void => {
      if (!exportFileBegin || !exportFileChunk || !exportFileCommit || !exportFileAbort) {
        toast(labels.uiMessages.unavailable, { variant: "warning" });
        return;
      }
      const resolution = resolveConversationExportServices(target, services, tabStore);
      if (!resolution.rpcReady) {
        // 远端连接尚未建立：明确提示，而不是静默无反应或误走本机 host。
        toast(labels.uiMessages.remoteNotReady, { variant: "warning" });
        return;
      }
      const scope: ConversationExportScope = {
        workspacePath: target.workspacePath,
        ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
        ...(resolution.remoteSessionId ? { remoteSessionId: resolution.remoteSessionId } : {}),
      };
      // 与 pane 共用同一条 workspace 连接（引用计数）；导出全程只读，不订阅。
      const connection = acquireWorkspaceConnection(
        scope,
        resolution.services.zcodeAgentService,
      );
      void runConversationExport({
        platform: { exportFileBegin, exportFileChunk, exportFileCommit, exportFileAbort },
        transport: connection.transport,
        request: {
          scope,
          sessionId: target.sessionId,
          title: target.title,
          labels: labels.labels,
          headerMeta: labels.headerMetaLine(target.workspacePath, target.sessionId),
        },
        messages: labels.uiMessages,
        formatBytes: labels.formatBytes,
        // 「在文件管理器中显示」= 打开所在目录并定位到导出的文件。不能用 openInFileManager：
        // 它对文件路径的语义是「用默认程序打开」，点了会直接打开导出的 .md。
        // 旧 preload 没有这个方法时不给动作按钮（runConversationExport 对 undefined 不渲染）。
        showInFileManager: showItemInFileManager
          ? (path) => void showItemInFileManager(path)
          : undefined,
      }).finally(() => connection.release());
    },
    [exportFileAbort, exportFileBegin, exportFileChunk, exportFileCommit, labels, services, showItemInFileManager, tabStore],
  );

  const canExport =
    platform.canOpenLocalFiles === true &&
    exportFileBegin !== undefined &&
    exportFileChunk !== undefined &&
    exportFileCommit !== undefined &&
    exportFileAbort !== undefined;
  return canExport ? exportMarkdown : null;
}
