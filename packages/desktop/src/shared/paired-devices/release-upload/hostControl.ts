import type { PairedDeviceId } from "@zcode/shared/paired-devices";
import { startReleaseUploadControl } from "./control.js";
import {
  createReleaseUploadEndpoint,
  type ReleaseUploadEndpoint,
  type ReleaseUploadEndpointOptions,
} from "./endpoint.js";

interface HostReleaseUploadOptions extends Omit<
  ReleaseUploadEndpointOptions,
  "role" | "relay" | "interfaceName" | "receiveUploads" | "getStunUrls"
> {
  getRelayUrl(): Promise<string | undefined | null>;
  getRelay(): Promise<ReleaseUploadEndpointOptions["relay"]>;
  getStunUrls(url: string): readonly string[];
  warn(message: string): void;
}

export function createHostReleaseUpload(options: HostReleaseUploadOptions) {
  let endpoint: ReleaseUploadEndpoint | undefined;
  let stopControl: (() => Promise<void>) | undefined;
  let start: Promise<void> | undefined;

  function mount(): void {
    const interfaceName = process.env.FENJUE_RELEASE_UPLOAD_INTERFACE;
    const privateDirectory = process.env.FENJUE_RELEASE_UPLOAD_CONTROL_DIR;
    if (
      options.pairedDeviceProductId !== "fenjue" ||
      !interfaceName ||
      !privateDirectory ||
      start ||
      stopControl
    )
      return;
    // Windows 下不再整体关闭：startReleaseUploadControl 会在写 control.json 前实测目录 DACL，
    // 继承 ACL 含 Users/Authenticated Users 等账户时抛错并经下方 catch 保持上传桥关闭。
    start = (async () => {
      const url = await options.getRelayUrl();
      if (!url?.startsWith("wss://")) return;
      stopControl = await startReleaseUploadControl({
        privateDirectory,
        async createEndpoint() {
          endpoint = createReleaseUploadEndpoint({
            ...options,
            role: "host",
            receiveUploads: false,
            relay: await options.getRelay(),
            interfaceName,
            async getStunUrls() {
              return options.getStunUrls(url);
            },
          });
          return endpoint;
        },
      });
    })()
      .catch(async () => {
        await endpoint?.dispose();
        endpoint = undefined;
        options.warn("release upload control unavailable");
      })
      .finally(() => {
        start = undefined;
      });
  }

  return {
    mount,
    async dispose() {
      await start;
      const stop = stopControl;
      stopControl = undefined;
      endpoint = undefined;
      await stop?.();
    },
    resetRelay() {
      endpoint?.resetRelay();
    },
    revokePeer(id: PairedDeviceId) {
      return endpoint?.revokePeer(id);
    },
    handleCapability(message: Parameters<ReleaseUploadEndpoint["handleCapability"]>[0]) {
      endpoint?.handleCapability(message);
    },
    handleSignal(message: Parameters<ReleaseUploadEndpoint["handleSignal"]>[0]) {
      endpoint?.handleSignal(message);
    },
    handleError(error: Parameters<ReleaseUploadEndpoint["handleError"]>[0]) {
      endpoint?.handleError(error);
    },
  };
}
