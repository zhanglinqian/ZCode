/**
 * paired-devices 标准调用示例：agent 靠模仿写代码，这里放的就是该模仿的那份。
 */
import type { PairedDeviceInboundAcceptor } from "./contract.js";

/** acceptor 的典型生命周期：start 一次，订阅对端上线，退出时 stop（幂等）。 */
export function exampleAcceptorLifecycle(
  acceptor: PairedDeviceInboundAcceptor,
): () => Promise<void> {
  const unsubscribe = acceptor.onPeerAttached((peer) => {
    console.info(`paired peer attached: ${peer.deviceId} (${peer.sessionId})`);
  });
  void acceptor.start();
  return async () => {
    unsubscribe();
    await acceptor.stop();
  };
}
