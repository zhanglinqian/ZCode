import { useEffect, useMemo } from "react";
import { remoteHostIdFromWorkspaceIdentity } from "@zcode/shared";
import { isPairedDeviceWorkspaceIdentity } from "@zcode/shared/paired-devices";
import type { IServiceAccessor } from "@zcode/services";
import { useServices } from "@/hooks/useServices.js";
import {
  useProviderSettingsServiceView,
  useProviderSettingsView,
  type ProviderSettingsRead,
} from "@/hooks/useProviderSettingsView.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

export interface ModelFactsServices {
  /** 模型与额度事实的唯一服务来源；对端工作区是对端代理（未就绪时为断连代理）。 */
  services: IServiceAccessor;
  paired: boolean;
  /** `controller` 或 `paired:<host 身份>`，只用于日志与缓存隔离。 */
  owner: string;
}

/**
 * 模型与额度事实的服务归属（docs/paired-devices §3.7）。
 *
 * 配对设备的工作区里，额度、套餐身份、供应商域必须读对端：任务花的是对端的额度，读控制端
 * 会显示另一台机器的数字。此前这几处与远程 SSH / Source 工作区共用「额度权益归控制端账号」
 * 的规则，配对设备没有被单独区分。
 *
 * 对端不可达时工作区服务是断连代理，读取报错即显示不可用；这里绝不回落控制端，否则界面会
 * 静默展示错误的额度。远程 SSH / Source 工作区保持现状，仍返回控制端的 base 服务。
 */
export function useModelFactsServices(workspaceIdentity?: string | null): ModelFactsServices {
  const paired = isPairedDeviceWorkspaceIdentity(workspaceIdentity);
  const workspaceServices = useServices();
  const baseWorkspaceServices = useBaseWorkspaceServices();
  const services = paired ? workspaceServices : baseWorkspaceServices;
  const owner = paired
    ? `paired:${remoteHostIdFromWorkspaceIdentity(workspaceIdentity as string) ?? ""}`
    : "controller";

  // 归属变化是一次性事件；验收时对照本机日志与对端日志里的 usage-stats 应答（§8）。
  useEffect(() => {
    logger.info("[model-facts] 服务归属", { owner, paired });
  }, [owner, paired]);

  return useMemo(() => ({ services, paired, owner }), [services, paired, owner]);
}

/**
 * 供应商设置视图跟随模型事实的归属：对端工作区读对端的 providerSettingsService，
 * 其余沿用控制端根环境快照。
 */
export function useModelFactsProviderSettingsView(facts: ModelFactsServices): ProviderSettingsRead {
  const serviceRead = useProviderSettingsServiceView(
    facts.paired ? facts.services.providerSettingsService : null,
  );
  const rootRead = useProviderSettingsView();
  return facts.paired ? serviceRead : rootRead;
}
