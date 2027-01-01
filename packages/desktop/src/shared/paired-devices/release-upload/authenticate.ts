import {
  deviceSessionHelloRejectFrameSchema,
  deviceSessionRejectedErrorCode,
  helloRejectReasonForError,
  type PairedDeviceId,
  type PairedDeviceProductId,
  type PairedDevicePublicKey,
} from "@zcode/shared/paired-devices";
import type { PairedDevicePeerSession } from "../contract.js";
import { completeDeviceSession, createDeviceSessionHandshake } from "../deviceSessionCrypto.js";
import { createFrameDecoder, encodeFrame } from "../frameCodec.js";
import type { PairedDeviceP2pByteStream } from "../p2p/contract.js";

/** 设备握手超时；与普通配对会话保持一致。 */
export const RELEASE_UPLOAD_AUTH_TIMEOUT_MS = 15_000;

/** 与 frameCodec 的单帧上限一致；认证帧本身很小，超限直接 fail closed。 */
const MAX_AUTH_FRAME_BYTES = 25 * 1024 * 1024;
const HELLO_FRAME = "hello";
const HELLO_REJECT_FRAME = "hello-reject";
const KEY_CONFIRM_FRAME = "key-confirm";
const READY_FRAME = "ready";
// 固定明文只用于证明对端已经派生出同一个 device session key；不引入新的密码原语，
// 由现有 deviceSessionCrypto 的 AES-256-GCM 会话帧保护。
const KEY_CONFIRM_PLAINTEXT = Buffer.from("zcode-paired-release-upload/v1/key-confirm", "utf8");
const READY_PLAINTEXT = Buffer.from("zcode-paired-release-upload/v1/ready", "utf8");

const authError = (reason: string): Error =>
  new Error(`paired-device.release-upload.auth.${reason}`);

export type ReleaseUploadAuthRole = "initiator" | "responder";

export interface ReleaseUploadAuthIdentity {
  deviceId: PairedDeviceId;
  privateKey: string;
  productId?: PairedDeviceProductId;
}

export interface ReleaseUploadAuthPeer {
  deviceId: PairedDeviceId;
  publicKey: PairedDevicePublicKey;
}

export interface AuthenticateReleaseUploadOptions {
  stream: PairedDeviceP2pByteStream;
  /** Host/source is initiator; target Main/responder waits for the signed hello first. */
  role: ReleaseUploadAuthRole;
  identity: ReleaseUploadAuthIdentity;
  peer: ReleaseUploadAuthPeer;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 对端签名 hello 验证通过并派生出 device session key 后调用一次。 */
  markAuthenticated?: () => void;
  /**
   * Target/responder only. Runs after signed hello and both key confirmations verify,
   * before the authenticated `ready` frame is sent. Recheck the current paired record/route
   * and dial the fixed publisher upstream here. The signal aborts if auth fails or is cancelled.
   */
  beforeReady?: (signal: AbortSignal) => unknown | Promise<unknown>;
}

export interface AuthenticatedReleaseUpload {
  session: PairedDevicePeerSession;
  /**
   * 与最终认证帧同批到达、尚未计入 TLS 的字节。消费方必须先按序写入固定 upstream/tunnel，
   * 之后再接管原 stream 的 data 事件（例如 ReleaseUploadCreditStream 会暂存监听器安装前的数据）。
   * 认证返回前会移除本模块安装的所有 stream/abort 监听和计时器。
   */
  head: Buffer;
}

/**
 * 在独立 release-upload PairedDeviceP2pByteStream 上完成：
 * 1) 现有签名 device hello + 会话密钥派生；
 * 2) 双向 AES-256-GCM key confirmation；
 * 3) target 的 beforeReady（复核 paired record/route 并拨固定 upstream）；
 * 4) target 发出受会话密钥保护的 ready 帧，Host 验证后才返回认证成功并交接 TLS 字节。
 * 本函数不主动发起任何网络连接；失败、超时、abort 或流关闭都会清理监听/计时器并关闭流。
 */
export function authenticateReleaseUploadStream(
  options: AuthenticateReleaseUploadOptions,
): Promise<AuthenticatedReleaseUpload> {
  return new Promise((resolve, reject) => {
    const { stream, role, identity, peer } = options;

    const ownHello = createDeviceSessionHandshake({
      identity,
      peerDeviceId: peer.deviceId,
    });

    let settled = false;
    let session: PairedDevicePeerSession | undefined;
    let confirmSent = false;
    let confirmReceived = false;
    let readyReceived = false;
    let awaitingBeforeReady = false;
    let markCalled = false;
    let raw = Buffer.alloc(0);
    let streamListenersAttached = true;
    const lifetimeAbort = new AbortController();

    const decoder = createFrameDecoder((value) => handleFrame(value));

    const removeStreamListeners = (): void => {
      if (!streamListenersAttached) return;
      streamListenersAttached = false;
      stream.off("data", onData);
      stream.off("close", onClose);
      stream.off("error", onError);
    };

    const removeAbortAndTimer = (): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const cleanup = (abortReason?: Error): void => {
      removeAbortAndTimer();
      removeStreamListeners();
      if (abortReason) {
        try {
          lifetimeAbort.abort(abortReason);
        } catch {
          // abort listener 抛错不能阻止认证清理。
        }
      }
    };

    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      const normalized = error instanceof Error ? error : new Error(String(error));
      cleanup(normalized);
      try {
        stream.destroy(normalized);
      } catch {
        // 流可能已经关闭。
      }
      reject(normalized);
    };

    const complete = (): void => {
      if (settled || !session) return;
      if (stream.destroyed) {
        fail(authError("streamClosed"));
        return;
      }
      settled = true;
      const head = raw.length > 0 ? Buffer.from(raw) : Buffer.alloc(0);
      raw = Buffer.alloc(0);
      cleanup();
      resolve({ session, head });
    };

    const sendKeyConfirm = (): void => {
      if (!session) return;
      stream.write(
        encodeFrame({
          type: KEY_CONFIRM_FRAME,
          payload: session.seal(KEY_CONFIRM_PLAINTEXT),
        }),
      );
      confirmSent = true;
    };

    const sendReady = (): void => {
      if (!session) return;
      stream.write(
        encodeFrame({
          type: READY_FRAME,
          payload: session.seal(READY_PLAINTEXT),
        }),
      );
    };

    const startBeforeReady = (): void => {
      awaitingBeforeReady = true;
      const finishReady = (): void => {
        if (settled) return;
        if (stream.destroyed) {
          fail(authError("streamClosed"));
          return;
        }
        sendReady();
        complete();
      };
      if (!options.beforeReady) {
        finishReady();
        return;
      }
      Promise.resolve()
        .then(() => options.beforeReady?.(lifetimeAbort.signal))
        .then(
          () => finishReady(),
          (error: unknown) => fail(error),
        );
    };

    const maybeStartReady = (): void => {
      if (role !== "responder" || !session || !confirmSent || !confirmReceived) return;
      if (awaitingBeforeReady || settled) return;
      startBeforeReady();
    };

    const markAuthenticated = (): void => {
      if (markCalled || !options.markAuthenticated) return;
      markCalled = true;
      options.markAuthenticated();
    };

    const handleHello = (peerHello: unknown): void => {
      try {
        session = completeDeviceSession({
          identity,
          peer,
          own: ownHello,
          peerHello,
        });
      } catch (error) {
        if (role === "responder") {
          const reason = helloRejectReasonForError(error);
          if (reason) {
            try {
              stream.write(
                encodeFrame(
                  deviceSessionHelloRejectFrameSchema.parse({
                    type: HELLO_REJECT_FRAME,
                    reason,
                  }),
                ),
              );
            } catch {
              // 拒绝帧写失败时仍按原错误关闭。
            }
          }
        }
        throw error;
      }
      if (role === "responder") {
        stream.write(encodeFrame({ type: HELLO_FRAME, hello: ownHello.hello }));
      }
      markAuthenticated();
      sendKeyConfirm();
      maybeStartReady();
    };

    const handleKeyConfirm = (frame: Record<string, unknown>): void => {
      if (!session) throw authError("expectedHello");
      if (confirmReceived) throw authError("keyConfirmationFailed");
      if (typeof frame.payload !== "string") throw authError("keyConfirmationFailed");
      let plaintext: Buffer;
      try {
        plaintext = session.open(frame.payload);
      } catch {
        throw authError("keyConfirmationFailed");
      }
      if (!plaintext.equals(KEY_CONFIRM_PLAINTEXT)) throw authError("keyConfirmationFailed");
      confirmReceived = true;
      maybeStartReady();
    };

    const handleReady = (frame: Record<string, unknown>): void => {
      if (role !== "initiator") throw authError("expectedKeyConfirmation");
      if (!session || !confirmSent || !confirmReceived) throw authError("keyConfirmationFailed");
      if (readyReceived) throw authError("unexpectedReady");
      if (typeof frame.payload !== "string") throw authError("readyAuthenticationFailed");
      let plaintext: Buffer;
      try {
        plaintext = session.open(frame.payload);
      } catch {
        throw authError("readyAuthenticationFailed");
      }
      if (!plaintext.equals(READY_PLAINTEXT)) throw authError("readyAuthenticationFailed");
      readyReceived = true;
      complete();
    };

    const handleFrame = (rawFrame: unknown): void => {
      if (settled) return;
      if (typeof rawFrame !== "object" || rawFrame === null) {
        throw authError("malformedFrame");
      }
      const frame = rawFrame as Record<string, unknown>;
      if (frame.type === HELLO_REJECT_FRAME) {
        const reject = deviceSessionHelloRejectFrameSchema.safeParse(frame);
        if (!reject.success) throw authError("malformedFrame");
        throw new Error(deviceSessionRejectedErrorCode(reject.data.reason));
      }
      if (!session) {
        if (frame.type !== HELLO_FRAME) throw authError("expectedHello");
        handleHello(frame.hello);
        return;
      }
      if (frame.type === KEY_CONFIRM_FRAME && !confirmReceived) {
        handleKeyConfirm(frame);
        return;
      }
      if (frame.type === READY_FRAME && role === "initiator" && confirmReceived) {
        handleReady(frame);
        return;
      }
      if (confirmSent && confirmReceived) throw authError("expectedReady");
      throw authError("expectedKeyConfirmation");
    };

    const feed = (chunk: Buffer): void => {
      raw = raw.length > 0 ? Buffer.concat([raw, chunk]) : Buffer.from(chunk);
      for (;;) {
        if (raw.length < 4) return;
        const length = raw.readUInt32BE(0);
        if (length > MAX_AUTH_FRAME_BYTES) throw new Error("paired-device.frame.tooLarge");
        if (raw.length < 4 + length) return;
        const frame = raw.subarray(0, 4 + length);
        raw = raw.subarray(4 + length);
        decoder.push(frame);
        // 认证帧后同批到达的字节已由 complete() 存入 head。
        if (settled) return;
        if (awaitingBeforeReady && raw.length > 0) {
          throw authError("unexpectedData");
        }
      }
    };

    const onData = (chunk: Buffer): void => {
      if (settled) return;
      if (awaitingBeforeReady) {
        fail(authError("unexpectedData"));
        return;
      }
      try {
        feed(chunk);
      } catch (error) {
        fail(error);
      }
    };

    const onClose = (): void => {
      fail(authError("streamClosed"));
    };

    const onError = (error: Error): void => {
      fail(error);
    };

    const onAbort = (): void => {
      fail(authError("aborted"));
    };

    const timer = setTimeout(() => {
      fail(authError("timeout"));
    }, options.timeoutMs ?? RELEASE_UPLOAD_AUTH_TIMEOUT_MS);

    stream.on("data", onData);
    stream.on("close", onClose);
    stream.on("error", onError);
    options.signal?.addEventListener("abort", onAbort, { once: true });

    if (options.signal?.aborted) {
      fail(authError("aborted"));
      return;
    }
    if (stream.destroyed) {
      fail(authError("streamClosed"));
      return;
    }
    if (role === "initiator") {
      try {
        stream.write(encodeFrame({ type: HELLO_FRAME, hello: ownHello.hello }));
      } catch (error) {
        fail(error);
      }
    }
  });
}
