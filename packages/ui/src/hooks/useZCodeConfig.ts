/**
 * ZCode Agent ConfigOptions 便捷 hooks
 *
 * 仅保留 V4ComposerToolbar 依赖的模型目录读取 hook；配置写路径统一走
 * v4 命令（switchModelConfig 等），本文件不含写路径 hooks。
 */
import { useShallow } from "zustand/react/shallow";
import { useEffect } from "react";
import { useServices } from "@/hooks/useServices.js";
import type { CodexModelCatalog } from "@zcode/shared/zcode-protocol-v4";
import { resolveTaskRestorePreloadConfigOptions } from "@/lib/taskModelRecovery.js";
import {
  getTaskMeta,
  useZCodeSessionStore,
  selectWorkspaceZCodeState,
} from "@/store/zcodeSessionStore.js";
import type { ConfigOptionsStatus } from "@/store/zcodeSessionStoreTypes.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab } from "@/store/tabStore.js";

function useActiveWorkspaceIdentity(workspacePath: string): string | undefined {
  return useTabStore((state) => {
    if (!state.activeTabId) {
      return undefined;
    }

    const activeTab = state.tabs.find((tab) => tab.id === state.activeTabId);
    if (!activeTab || !isWorkspaceTab(activeTab) || activeTab.workspacePath !== workspacePath) {
      return undefined;
    }

    return activeTab.workspaceIdentity;
  });
}

/** 获取 toolbar 当前作用域的 configOptions：active task 读 task 快照，草稿态读 workspace 默认配置。 */
export function useToolbarConfigOptions(
  workspacePath: string,
  taskId: string | null,
  workspaceIdentity?: string,
) {
  const activeWorkspaceIdentity = useActiveWorkspaceIdentity(workspacePath);
  const resolvedWorkspaceIdentity = workspaceIdentity ?? activeWorkspaceIdentity;
  const { configOptions, configOptionsStatus } = useZCodeSessionStore(
    useShallow((state) => {
      const workspaceState = selectWorkspaceZCodeState(
        state,
        workspacePath,
        resolvedWorkspaceIdentity,
      );
      if (taskId && workspaceState.activeTaskId === taskId) {
        const taskConfigOptions = workspaceState.taskConfigOptionsByTaskId[taskId];
        const taskConfigOptionsStatus = workspaceState.taskConfigOptionsStatusByTaskId[taskId];
        if (taskConfigOptions) {
          return {
            configOptions: taskConfigOptions,
            configOptionsStatus: taskConfigOptionsStatus ?? "ready",
          };
        }

        const taskMeta = getTaskMeta(workspaceState, taskId);
        const preloadedConfigOptions = resolveTaskRestorePreloadConfigOptions({
          taskMeta: {
            provider: taskMeta?.provider ?? workspaceState.selectedProvider,
            model: taskMeta?.model,
          },
        });
        return {
          configOptions: preloadedConfigOptions,
          configOptionsStatus: preloadedConfigOptions.length > 0 ? "loading" : "idle",
        };
      }

      return {
        configOptions: workspaceState.configOptions,
        configOptionsStatus: workspaceState.configOptionsStatus,
      };
    }),
  );

  return {
    configOptions: configOptions ?? [],
    status: configOptionsStatus as ConfigOptionsStatus,
    loading: configOptionsStatus === "loading",
    error: configOptionsStatus === "error",
  };
}

/**
 * 订阅当前 workspace 的 Codex 模型目录。
 * 目录由目标端 CLI 经 workspace-config topic 取得，Host 以 workspace_config_options_update
 * 下发；这里只把它写进 workspace state，不缓存第二份。旧 CLI 的事件不带该字段，保持 null。
 */
export function useWorkspaceCodexModels(
  workspacePath: string,
  workspaceIdentity?: string,
): CodexModelCatalog | null {
  const setCodexModels = useZCodeSessionStore((state) => state.setCodexModels);
  const services = useServices();
  const { zcodeTaskService } = services;
  useEffect(() => {
    const subscription = zcodeTaskService.onDynamicWorkspaceEvent({
      workspacePath,
      workspaceIdentity,
    })((event) => {
      if (event.type !== "workspace_config_options_update" || event.codexModels === undefined) return;
      setCodexModels(workspacePath, event.codexModels, workspaceIdentity);
    });
    return () => subscription.dispose();
  }, [workspacePath, workspaceIdentity, setCodexModels, zcodeTaskService]);
  return useZCodeSessionStore(
    (state) => selectWorkspaceZCodeState(state, workspacePath, workspaceIdentity).codexModels,
  );
}
