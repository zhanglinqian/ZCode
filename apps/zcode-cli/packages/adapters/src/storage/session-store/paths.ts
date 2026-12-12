import { resolveDefaultZCodeSessionDbPath } from "@zcode/shared/node";

export { LEGACY_DEFAULT_SESSION_DB_PATH } from "@zcode/shared/node";

export function getDefaultSessionDbPath(): string {
  return resolveDefaultZCodeSessionDbPath();
}
