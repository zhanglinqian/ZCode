/**
 * paired-devices 对外契约：调用方要想正确调用就必须知道的一切都写在这里；其余对外不可见。
 * 前置/后置与幂等性：
 * - `startInboundPairedDeviceAcceptor`：同一时刻只允许一个监听；重复 start 抛错；stop 幂等。
 * - 对端必须先通过设备签名握手，才会向主窗口 Host 请求 attachment；握手失败只关闭该连接。
 * - 不同 `deviceId` 的桌面控制端并发接入，不设连接数量上限；仅同一 `deviceId` 重连就绪后关闭其旧连接（`superseded`）。
 */
import type { PairedDeviceId } from "@zcode/shared/paired-devices";
import type { ByteStream } from "../../shared/paired-devices/index.js";

export interface PairedDeviceInboundPeer {
  deviceId: PairedDeviceId;
  sessionId: string;
}

export interface PairedDeviceInboundAcceptor {
  /** 监听 LAN 端口；resolve 时已完成 bind。 */
  start(): Promise<{ port: number }>;
  stop(): Promise<void>;
  /** 目录失效后调用；废弃在途admission，手机先发认证撤销通知再结束流，重复调用无副作用。 */
  disconnectDevice(deviceId: string): void;
  /** 新的对端连接通过握手并挂到主窗口 Host 后触发。 */
  onPeerAttached(listener: (peer: PairedDeviceInboundPeer) => void): () => void;
  /**
   * 已接入的对端连接关闭后触发（同设备重连被替换、撤销、acceptor 停止、连接断开都会触发）。
   * 握手阶段就失败的连接从未接入，不触发。
   */
  onPeerDetached(listener: (peer: PairedDeviceInboundPeer) => void): () => void;
  /** 当前已接入对端的快照；界面读取在线状态用，变化时配合 onPeerAttached / onPeerDetached。 */
  listPeers(): PairedDeviceInboundPeer[];
  /** 处理一条经中枢殿中继到达的入站字节流（由中继客户端在收到 stream-open 时调用）。 */
  handleRelayStream(stream: ByteStream): void;
  /** 处理一条已完成 ICE/DataChannel 建链的 P2P 流；仍需通过原设备签名 hello 才能接入 Host。 */
  handleP2PStream(
    stream: ByteStream,
    sourceDeviceId: PairedDeviceId,
    onAuthenticated: () => void,
  ): void;
  /** 为稳定邀请码构造当前 LAN 路由；acceptor 未启动时抛错。 */
  createPairingCode(token: string): Promise<import("@zcode/shared/paired-devices").PersistentLanPairingCodePayload>;
  /** 裁决一条等待中的配对申请；该申请已超时或不存在时返回 false。 */
  resolvePairing(pairRequestId: string, accept: boolean): Promise<boolean>;
}
