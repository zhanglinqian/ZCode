import assert from "node:assert/strict";
import { test } from "node:test";
import { networkInterfaces } from "node:os";
import { monitorReleaseUploadRoute } from "../../packages/desktop/src/shared/paired-devices/release-upload/directRoute.ts";

const local = Object.entries(networkInterfaces()).flatMap(([interfaceName, addresses]) =>
  (addresses ?? [])
    .filter(({ address, family, internal }) => family === "IPv4" && !internal && !address.startsWith("10.9.0."))
    .map(({ address }) => ({ interfaceName, address })),
)[0];

for (const [result, expectedError, samplesAfterAdmission] of [
  [false, "release-upload.directRouteChanged", 1],
  [undefined, "release-upload.directRouteUnverified", 2],
]) {
  test(`route monitor closes after ${expectedError}`, { skip: !local }, async () => {
    const pair = {
      local: { protocol: "udp", type: "host", address: local.address, candidate: "host" },
      remote: { protocol: "udp", type: "srflx", address: "192.0.2.1", candidate: "srflx" },
    };
    const connection = {
      sctpTransport: { dtlsTransport: { iceTransport: { getSelectedCandidatePair: () => pair } } },
      iceConnectionStateChange: { subscribe: () => ({ unSubscribe() {} }) },
    };
    let samples = 0;
    const loss = Promise.withResolvers();
    const stop = await monitorReleaseUploadRoute({
      connection,
      interfaceName: local.interfaceName,
      signal: new AbortController().signal,
      verifyRoute: async () => (++samples === 1 ? true : result),
      onLost: loss.resolve,
    });
    const deadline = setTimeout(() => loss.reject(new Error("route monitor did not close")), 2_000);
    try {
      assert.equal((await loss.promise).message, expectedError);
      assert.equal(samples, 1 + samplesAfterAdmission);
    } finally {
      clearTimeout(deadline);
      stop();
    }
  });
}
