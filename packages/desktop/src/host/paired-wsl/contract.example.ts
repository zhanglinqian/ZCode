import type { RemoteProjectDirectory } from "@zcode/services";
import type { DesktopPairedWslContract } from "./contract.js";

export async function exampleDesktopPairedWsl(
  projection: DesktopPairedWslContract,
  local: RemoteProjectDirectory,
) {
  const directory = await projection.project(local);
  return directory.hosts.filter((host) => host.pairedParentHostId);
}
