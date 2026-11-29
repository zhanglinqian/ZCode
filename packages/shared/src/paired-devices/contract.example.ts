/**
 * paired-devices 标准调用示例：agent 靠模仿写代码，这里放的就是该模仿的那份。
 */
import { normalizePairingCodeInput, pairingRequestSchema } from "./contract.js";

/** 用户输入先归一成标准短配对码，再随配对申请进入 wire schema。 */
export function exampleNormalizeAndValidatePairingCode(rawInput: string): boolean {
  const code = normalizePairingCodeInput(rawInput);
  if (!code) return false;
  const request = pairingRequestSchema.safeParse({
    pairRequestId: "req-1",
    requester: {
      deviceId: "0123456789abcdef0123456789abcdef",
      displayName: "MacBook Air",
      platform: "darwin",
      appVersion: "4.0.2",
      publicKey: "MCowBQYDK2VwAyEA",
    },
    requestedAt: Date.now(),
    signature: "c2lnbmF0dXJl",
  });
  return request.success;
}
