import { createCredentialService } from "@zcode/services/node";
import {
  pairedDeviceRecordSchema,
  type PairedDeviceId,
  type PairedDevicePublicKey,
  type PairedDeviceRecord,
} from "@zcode/shared/paired-devices";

const RECORDS_CREDENTIAL_KEY = "paired-devices:records:v1";

/**
 * 已配对设备目录（Main 进程唯一 owner）。
 *
 * 放在系统凭据密文里而不是 AppSettings：AppSettings 会被旧版本整份写回而丢弃未知字段，
 * 配对关系一旦丢失对端就需要重新批准；凭据文件没有这种回写路径。
 */
export interface PairedDeviceStore {
  list(): Promise<PairedDeviceRecord[]>;
  /**
   * 丢弃进程内缓存并从凭据文件重读，返回最新目录。
   * 写入只发生在 Main 进程；Host 进程是只读方，长驻缓存会看不到之后新增/撤销的配对，
   * 因此 Host 侧每次连接前、列目录前都要走这里（docs/paired-devices §7.3.2）。
   */
  reload(): Promise<PairedDeviceRecord[]>;
  /** 同一 deviceId可更新展示字段，但公钥与角色一经批准不可变；改变授权须先撤销。 */
  upsert(record: PairedDeviceRecord): Promise<void>;
  refreshLanEndpoints(
    devices: readonly { deviceId: PairedDeviceId; host: string; port: number }[],
  ): Promise<void>;
  remove(deviceId: PairedDeviceId): Promise<void>;
  /** 入站握手用的查表：未配对或已撤销返回 undefined。 */
  resolvePublicKey(
    deviceId: PairedDeviceId,
  ): Promise<PairedDevicePublicKey | undefined>;
  /** 配对身份授权必须与公钥在同一次目录读取中取得。 */
  resolveRecord(
    deviceId: PairedDeviceId,
  ): Promise<PairedDeviceRecord | undefined>;
}

let singletonStore: PairedDeviceStore | undefined;

/**
 * 进程内唯一实例。目录带内存缓存，若每个调用点各建一份，写入与读取会落在不同缓存上，
 * 表现为「改名/撤销返回成功但列表不变」。需要独立实例的测试可用 createIsolatedPairedDeviceStore。
 */
export function createPairedDeviceStore(): PairedDeviceStore {
  singletonStore ??= createIsolatedPairedDeviceStore();
  return singletonStore;
}

export function createIsolatedPairedDeviceStore(): PairedDeviceStore {
  const credentials = createCredentialService();
  let cache: Promise<PairedDeviceRecord[]> | undefined;
  let writeChain: Promise<unknown> = Promise.resolve();

  const read = (): Promise<PairedDeviceRecord[]> => {
    cache ??= (async () => {
      const stored = await credentials.loadMany([RECORDS_CREDENTIAL_KEY]);
      const raw = stored[RECORDS_CREDENTIAL_KEY];
      if (!raw) return [];
      try {
        // 单条损坏不应丢掉整份配对关系：逐条校验，跳过非法项。
        const items: unknown = JSON.parse(raw);
        if (!Array.isArray(items)) return [];
        return items.flatMap((item) => {
          const record = pairedDeviceRecordSchema.safeParse(item);
          return record.success ? [record.data] : [];
        });
      } catch {
        return [];
      }
    })();
    return cache;
  };

  const mutate = (
    change: (current: PairedDeviceRecord[]) => PairedDeviceRecord[],
  ): Promise<void> => {
    // 串行化写操作；缓存在写入成功后才替换，失败时保留旧值。
    const operation = writeChain.then(async () => {
      const current = await read();
      const next = change(current);
      if (next === current) return;
      await credentials.updateMany({
        [RECORDS_CREDENTIAL_KEY]: JSON.stringify(next),
      });
      cache = Promise.resolve(next);
    });
    writeChain = operation.catch(() => undefined);
    return operation;
  };

  return {
    list: read,
    // 写链在飞行中时等它落盘，避免 reload 读到旧值后又被在途写入的缓存覆盖。
    reload: async () => {
      await writeChain;
      cache = undefined;
      return read();
    },
    upsert: (record) =>
      mutate((current) => {
        const existing = current.find((item) => item.deviceId === record.deviceId);
        if (
          existing &&
          (existing.publicKey !== record.publicKey || existing.clientRole !== record.clientRole)
        ) {
          throw new Error("paired-device.identityChangeRequiresRevoke");
        }
        return [record, ...current.filter((item) => item.deviceId !== record.deviceId)];
      }),
    // 发现回调与撤销、改名可能交错。只在写队列里匹配现有配对，不能用旧快照 upsert。
    refreshLanEndpoints: (devices) =>
      mutate((current) => {
        let changed = false;
        const next = current.map((record) => {
          const hit = devices.find((device) => device.deviceId === record.deviceId);
          if (
            !hit ||
            (record.lanEndpoint?.host === hit.host && record.lanEndpoint.port === hit.port)
          )
            return record;
          changed = true;
          return { ...record, lanEndpoint: { host: hit.host, port: hit.port } };
        });
        return changed ? next : current;
      }),
    remove: (deviceId) =>
      mutate((current) => current.filter((item) => item.deviceId !== deviceId)),
    async resolvePublicKey(deviceId) {
      const record = (await read()).find((item) => item.deviceId === deviceId);
      return record?.publicKey;
    },
    async resolveRecord(deviceId) {
      return (await read()).find((item) => item.deviceId === deviceId);
    },
  };
}
