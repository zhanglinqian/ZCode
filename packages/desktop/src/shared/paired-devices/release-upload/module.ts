export const releaseUploadModule = {
  id: "release-upload",
  requires: ["desktop", "paired-devices", "paired-device-p2p"],
  provides: ["release-upload"],
  publicEntrypoints: ["index.ts"],
} as const;
