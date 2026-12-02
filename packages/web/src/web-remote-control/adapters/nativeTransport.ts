import {
  parseWebRemoteControlAppPayload,
  WEB_REMOTE_CONTROL_RPC_TRANSPORT_LIMITS,
  type WebRemoteControlAppPayload,
} from "@zcode/shared";
import type { WebRemoteControlPayloadSendResult } from "@zcode/client";
import type { WebRemoteControlTerminalTransportOptions } from "#src/web-remote-control/contracts/transport.js";

export interface NativeTransportPort {
  post(value: unknown): void;
  subscribe(listener: (value: unknown) => void): () => void;
}

/** 原生拥有设备连接，Web仅拥有本页面接入代际和既有RPC恢复。 */
export class NativeTerminalTransport {
  private generation = 0;
  private ready = false;
  private disposed = false;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectAttempts = 0;
  private unsubscribe?: () => void;
  private waiters = new Set<{ resolve(): void; reject(error: Error): void }>();
  constructor(
    private readonly port: NativeTransportPort,
    private readonly options: WebRemoteControlTerminalTransportOptions,
  ) {}

  start(): void {
    if (this.disposed) return;
    this.unsubscribe ??= this.port.subscribe((value) => this.receive(value));
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.ready = false;
    this.generation += 1;
    this.options.onStateChange("connecting");
    this.port.post({ version: 1, generation: this.generation, type: "connect" });
  }

  private receive(value: unknown): void {
    if (this.disposed || !value || typeof value !== "object") return;
    const event = value as Record<string, unknown>;
    if (event.version !== 1 || event.generation !== this.generation) return;
    if (event.type === "ready") {
      this.ready = true;
      this.reconnectAttempts = 0;
      this.options.onStateChange("paired");
      for (const waiter of this.waiters) waiter.resolve();
      this.waiters.clear();
      this.options.onSendReady?.({ kind: "reconnected-socket" });
    } else if (event.type === "closed") {
      this.ready = false;
      if (event.revoked === true) {
        this.dispose();
        this.options.onFailure({ reason: "desktop-disconnected", message: "设备已撤销配对，请重新配对" });
        return;
      }
      this.options.onRawTransportFault?.("native-closed");
      this.options.onStateChange("reconnecting");
      clearTimeout(this.reconnectTimer);
      const delay = Math.min(10000, 500 * 2 ** Math.min(this.reconnectAttempts++, 5));
      this.reconnectTimer = setTimeout(() => this.start(), delay + Math.random() * 500);
    } else if (event.type === "frame" && this.ready) {
      if (
        new TextEncoder().encode(JSON.stringify(event.payload)).length >
        WEB_REMOTE_CONTROL_RPC_TRANSPORT_LIMITS.maxPhysicalFrameBytes
      ) {
        this.options.onRawTransportFault?.("native-oversize");
        return;
      }
      const payload = parseWebRemoteControlAppPayload(event.payload);
      if (payload && !this.options.onRawTransportPayload?.(payload))
        this.options.onPayload(payload);
    }
  }

  measurePayloadBytes(payload: WebRemoteControlAppPayload): number {
    return new TextEncoder().encode(JSON.stringify(payload)).length;
  }
  sendPayloadResult(payload: WebRemoteControlAppPayload): WebRemoteControlPayloadSendResult {
    const bytes = this.measurePayloadBytes(payload);
    const maxBytes = WEB_REMOTE_CONTROL_RPC_TRANSPORT_LIMITS.maxPhysicalFrameBytes;
    if (bytes > maxBytes) return { kind: "oversize", bytes, maxBytes };
    if (!this.ready || this.disposed) return { kind: "unavailable" };
    this.port.post({ version: 1, generation: this.generation, type: "send", payload });
    return { kind: "sent", bytes };
  }
  sendPayload(payload: WebRemoteControlAppPayload): boolean {
    return this.sendPayloadResult(payload).kind === "sent";
  }
  suspend(): void {
    this.options.onStateChange("suspended");
  }
  recoverInBackground(): void {
    if (!this.disposed && !this.ready) this.start();
  }
  async recoverConnection(timeoutMs = 15_000): Promise<void> {
    if (this.disposed) throw new Error("Native transport disposed");
    if (this.ready) return;
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new Error("Native transport timeout"));
      }, timeoutMs);
      this.waiters.add(waiter);
      this.start();
    });
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.reconnectTimer);
    this.ready = false;
    this.unsubscribe?.();
    this.port.post({ version: 1, generation: this.generation, type: "disconnect" });
    for (const waiter of this.waiters) waiter.reject(new Error("Native transport disposed"));
    this.waiters.clear();
  }
}
