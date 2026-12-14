/** 配对设备在 Main / Host 之间共享的类型；与进程角色无关。 */
import type {
  PairedDeviceId,
  PairedDevicePlatform,
  PairedDeviceProductId,
  PairedDevicePublicKey,
} from "@zcode/shared/paired-devices";

/** 本机设备身份。私钥只存在于当前进程内存与系统凭据密文中，不进 Renderer、日志或 wire。 */
export interface PairedDeviceIdentity {
  deviceId: PairedDeviceId;
  publicKey: PairedDevicePublicKey;
  privateKey: string;
  displayName: string;
  platform: PairedDevicePlatform;
  appVersion: string;
  /** 产品归属；未提供时按编译期产品身份处理。 */
  productId?: PairedDeviceProductId;
}

export interface PairedDevicePeerSession {
  /** 把一段字节封成可发送的会话帧。 */
  seal(plaintext: Buffer): string;
  /** 解开对端会话帧；认证失败或 counter 回退时抛错，调用方必须终止该连接。 */
  open(wire: string): Buffer;
}
