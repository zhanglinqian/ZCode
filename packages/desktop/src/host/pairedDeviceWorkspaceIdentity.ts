import {
  Event,
  ProxyChannel,
  type CancellationToken,
  type IChannelServer,
  type IServerChannel,
} from "@zcode/rpc";
import { mapTopicWireEvent } from "@zcode/services/node";
import {
  ICredentialService,
  IProviderProvisioningTargetService,
  type ICredentialService as ICredentialServiceType,
  type ISourceServerWorkspaceService,
} from "@zcode/services";
import {
  ServiceChannels,
  buildServerRemoteWorkspaceIdentity,
  sourceServerResolveWorkspaceRequestSchema,
  sourceServerResolveWorkspaceResultSchema,
  type SourceServerMigrationReport,
} from "@zcode/shared";
import {
  TopicWireFrameAssembler,
  parseSessionsIndexTopic,
  parseWorkspaceConfigTopic,
  sessionsIndexTopic,
  sessionsIndexTopicFrameSchema,
  workspaceConfigTopic,
  workspaceConfigTopicFrameSchema,
} from "@zcode/shared/zcode-protocol-v4";
import { realpath } from "node:fs/promises";

/** 目标端返回值里表示 workspace 身份的键；路径类字段（path/cwd/root）不在其中。 */
const OUTGOING_IDENTITY_KEYS = new Set(["workspaceId", "workspaceKey", "workspaceIdentity"]);

function isPlainRecord(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}

function isTraversable(value: unknown): value is Record<string, unknown> {
  return Boolean(
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !ArrayBuffer.isView(value) &&
    !(value instanceof ArrayBuffer) &&
    !(value instanceof Date) &&
    isPlainRecord(value),
  );
}

interface PairedWorkspaceMapping {
  /** 目标端的真实路径（原样，不归一）。 */
  workspacePath: string;
  /** 控制端使用的稳定身份。 */
  workspaceIdentity: string;
}

export class PairedDeviceWorkspaceIdentityMapper {
  private readonly byIdentity = new Map<string, PairedWorkspaceMapping>();
  private readonly byPath = new Map<string, PairedWorkspaceMapping>();

  public register(mapping: PairedWorkspaceMapping): void {
    this.byIdentity.set(mapping.workspaceIdentity, mapping);
    this.registerOutgoingPath(mapping);
  }

  public registerOutgoingPath(mapping: PairedWorkspaceMapping): void {
    this.byPath.set(mapping.workspacePath, mapping);
  }

  /** 入方向：identity → 真实路径。identity 与复合串都带独特前缀，整串替换不会误伤。 */
  public mapIncoming(value: unknown): unknown {
    if (typeof value === "string") {
      const exact = this.byIdentity.get(value);
      if (exact) return exact.workspacePath;
      const sessionsIdentity = parseSessionsIndexTopic(value);
      if (sessionsIdentity) {
        const mapped = this.byIdentity.get(sessionsIdentity);
        if (mapped) return sessionsIndexTopic(mapped.workspacePath);
      }
      const configIdentity = parseWorkspaceConfigTopic(value);
      if (configIdentity) {
        const mapped = this.byIdentity.get(configIdentity);
        if (mapped) return workspaceConfigTopic(mapped.workspacePath);
      }
      return value;
    }
    if (Array.isArray(value)) return value.map((item) => this.mapIncoming(item));
    if (!isTraversable(value)) return value;
    const mapped = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, this.mapIncoming(item)]),
    );
    // 配对身份只是控制端路由地址；解包后若 key 已等于本地路径，应恢复路径 fallback。
    // 冗余显式 identity 会跳过冷恢复上下文，并阻止 CLI 用真实目录证明历史路径归属。
    if (
      typeof value.workspaceIdentity === "string" &&
      this.byIdentity.has(value.workspaceIdentity) &&
      mapped.workspaceIdentity === mapped.workspacePath &&
      !mapped.remoteSessionId
    ) {
      delete mapped.workspaceIdentity;
    }
    return mapped;
  }

  /** 出方向：真实路径 → identity，仅限复合 topic 串与身份字段。 */
  public mapOutgoing<T>(value: T): T {
    return this.mapOutgoingValue(value) as T;
  }

  private mapOutgoingValue(value: unknown): unknown {
    if (typeof value === "string") {
      const sessionsPath = parseSessionsIndexTopic(value);
      if (sessionsPath) {
        const mapped = this.byPath.get(sessionsPath);
        if (mapped) return sessionsIndexTopic(mapped.workspaceIdentity);
      }
      const configPath = parseWorkspaceConfigTopic(value);
      if (configPath) {
        const mapped = this.byPath.get(configPath);
        if (mapped) return workspaceConfigTopic(mapped.workspaceIdentity);
      }
      return value;
    }
    if (Array.isArray(value)) return value.map((item) => this.mapOutgoing(item));
    if (!isTraversable(value)) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        if (OUTGOING_IDENTITY_KEYS.has(key) && typeof item === "string") {
          const mapped = this.byPath.get(item);
          if (mapped) return [key, mapped.workspaceIdentity];
        }
        return [key, this.mapOutgoing(item)];
      }),
    );
  }
}

class PairedDeviceServerChannel implements IServerChannel {
  public constructor(
    private readonly inner: IServerChannel,
    private readonly mapper: PairedDeviceWorkspaceIdentityMapper,
  ) {}

  public async call<T>(
    context: string,
    command: string,
    args?: unknown,
    cancellationToken?: CancellationToken,
  ): Promise<T> {
    const result = await this.inner.call<T>(
      context,
      command,
      this.mapper.mapIncoming(args),
      cancellationToken,
    );
    return this.mapper.mapOutgoing(result) as T;
  }

  public listen<T>(context: string, event: string, arg?: unknown): Event<T> {
    const innerEvent = this.inner.listen<unknown>(context, event, this.mapper.mapIncoming(arg));
    // 分片帧必须先有界重组再映射再重编码；复用 Source mapper 的同一出口，避免两套重组逻辑。
    if (event === "onDynamicSessionsIndexFrame") {
      return mapTopicWireEvent(
        innerEvent,
        this.mapper,
        () => new TopicWireFrameAssembler(sessionsIndexTopicFrameSchema),
      ) as Event<T>;
    }
    if (event === "onDynamicWorkspaceConfigFrame") {
      return mapTopicWireEvent(
        innerEvent,
        this.mapper,
        () => new TopicWireFrameAssembler(workspaceConfigTopicFrameSchema),
      ) as Event<T>;
    }
    return Event.map(innerEvent, (value) => this.mapper.mapOutgoing(value)) as Event<T>;
  }
}

/**
 * 控制端打开项目前经 resolveWorkspace 登记映射。身份由「控制端发来的路径字符串」派生，
 * 与控制端 buildRemoteWorkspaceIdentity 的派生规则一致；真实路径（realpath）另登记一条，
 * 仅用于出方向把目标端返回的真实路径折算成同一身份。
 */
export function createPairedDeviceWorkspaceService(params: {
  deviceId: string;
  mapper: PairedDeviceWorkspaceIdentityMapper;
}): ISourceServerWorkspaceService {
  return {
    async resolveWorkspace(rawRequest) {
      const request = sourceServerResolveWorkspaceRequestSchema.parse(rawRequest);
      const workspacePath = request.workspacePath.trim();
      if (!workspacePath) throw new Error("paired-device.workspacePathRequired");
      // 与控制端 buildRemoteWorkspaceIdentity(server 目标) 的派生规则一致：
      // authority = serverId `paired-device-<deviceId>`，路径取发来的字符串。
      const workspaceIdentity = buildServerRemoteWorkspaceIdentity({
        serverId: `paired-device-${params.deviceId}`,
        workspacePath,
      });
      params.mapper.register({ workspacePath, workspaceIdentity });
      // 目录不可达时 realpath 失败不阻断：随后的 readdir 准备步骤会给出明确的目录不可用错误。
      const realPath = await realpath(workspacePath).catch(() => null);
      if (realPath && realPath !== workspacePath) {
        // 根因：Windows realpath 的反斜杠曾覆盖入站身份，Host/CLI 因而用不同 key 解析同一会话。
        // 别名只服务返回方向；请求身份必须继续映射到控制端传来的路径表示。
        params.mapper.registerOutgoingPath({ workspacePath: realPath, workspaceIdentity });
      }
      return sourceServerResolveWorkspaceResultSchema.parse({
        canonicalWorkspaceKey: workspaceIdentity,
        mergedKeys: [],
      });
    },
    // 配对设备是桌面 Host，没有 Source 的数据迁移流程；这些入口按「无待处理项」如实返回。
    getFailedPathCount: async () => 0,
    getAbandonedPathCount: async () => 0,
    listMigrationReports: () => emptyMigrationReport(),
    abandonFailedWorkspace: () => emptyMigrationReport(),
    retryWorkspaceMigration: () => emptyMigrationReport(),
  };
}

function emptyMigrationReport(): Promise<SourceServerMigrationReport> {
  return Promise.resolve({ rows: [] });
}

export function createPairedDeviceAttachmentServer(params: {
  inner: IChannelServer<string>;
  deviceId: string;
}): IChannelServer<string> {
  const mapper = new PairedDeviceWorkspaceIdentityMapper();
  const workspaceChannel = ProxyChannel.fromService(
    createPairedDeviceWorkspaceService({ deviceId: params.deviceId, mapper }),
  );

  return {
    registerChannel(channelName, channel) {
      if (channelName === ServiceChannels.SourceServerWorkspace) {
        params.inner.registerChannel(channelName, workspaceChannel);
        return;
      }
      if (channelName === IProviderProvisioningTargetService.channelName) {
        // Provider Provisioning 会跨 Environment 写入凭据；配对对端的模型配置归它自己，
        // 这里快速拒绝而不是让控制端等到 Unknown channel 超时。
        params.inner.registerChannel(
          channelName,
          ProxyChannel.fromService(
            createRejectingProxy(IProviderProvisioningTargetService.channelName),
          ),
        );
        return;
      }
      if (channelName === ICredentialService.channelName) {
        // 凭据读取/恢复属于本机桌面；配对对端即使可信也不经网络拿凭据。
        params.inner.registerChannel(
          channelName,
          ProxyChannel.fromService(createRejectingCredentialService()),
        );
        return;
      }
      params.inner.registerChannel(channelName, new PairedDeviceServerChannel(channel, mapper));
    },
    ready() {
      params.inner.ready?.();
    },
  };
}

/** 任意方法都快速拒绝的占位服务；用于不该经网络暴露给配对对端的通道。 */
function createRejectingProxy(channelName: string): Record<string, () => Promise<never>> {
  const reject = async (): Promise<never> => {
    throw Object.assign(new Error(`${channelName} is not available to paired devices`), {
      kind: "feature_disabled" as const,
    });
  };
  return new Proxy({}, { get: () => reject });
}

function createRejectingCredentialService(): ICredentialServiceType {
  const reject = async (): Promise<never> => {
    throw Object.assign(new Error("Credentials are not available to paired devices"), {
      kind: "feature_disabled" as const,
    });
  };
  return new Proxy({} as ICredentialServiceType, {
    get: (_target, key) => {
      if (typeof key !== "string" || key === "then" || /^on[A-Z]/.test(key)) return undefined;
      return reject;
    },
  });
}
