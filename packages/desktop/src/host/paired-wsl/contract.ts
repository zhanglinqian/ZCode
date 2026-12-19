import type { IServiceAccessor, RemoteProjectDirectory } from "@zcode/services";
import type { ServerConnectOptions, ServerRemoteInfo } from "@zcode/shared";

export interface PairedWslConnection {
  serverInfo: ServerRemoteInfo;
  services: IServiceAccessor;
  dispose(): void;
}

export interface DesktopPairedWslContract {
  /** 只投影当前配对设备登记的 WSL；不写控制端成员表，重复读取复用在线连接。 */
  project(directory: RemoteProjectDirectory): Promise<RemoteProjectDirectory>;
  /** 只接受当前投影下发的目标。父连接失效时通知 registry 关闭子连接。 */
  open(target: ServerConnectOptions, close: () => void): PairedWslConnection;
}
