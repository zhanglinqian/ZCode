import type { MobileAppEntrypoint } from "./contract.js";

/** verify_updates.dart 通过公共入口使用更新协议。 */
export const updateProbeImport: `package:fenjue_mobile/${MobileAppEntrypoint}` =
  "package:fenjue_mobile/update/protocol.dart";
