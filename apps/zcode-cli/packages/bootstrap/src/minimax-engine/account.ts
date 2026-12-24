import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

export interface MinimaxAccountState {
  state: "authenticated" | "authorizing" | "signed-out" | "unknown";
  region?: string;
}

type AuthStateFile = { status?: unknown; region?: unknown };

/**
 * 只读 `mcode` 的登录状态文件 `<dataDir>/auth/prod/<region>/mcode-public/auth-state.json` 的
 * `status` / `region` 字段，不读 `auth.json`（令牌）也不读任何凭据。2026-12-24 实测：
 * 登录后 `status` 为 `authenticated`，`mcode login --no-browser` 等待授权时为 `authorizing`。
 */
export async function readMinimaxAccountState(dataDir: string): Promise<MinimaxAccountState> {
  const prodRoot = join(dataDir, "auth", "prod");
  let regions: string[];
  try {
    regions = await readdir(prodRoot);
  } catch {
    return { state: "signed-out" };
  }
  for (const regionDir of regions) {
    const file = join(prodRoot, regionDir, "mcode-public", "auth-state.json");
    let parsed: AuthStateFile;
    try {
      parsed = JSON.parse(await readFile(file, "utf8")) as AuthStateFile;
    } catch {
      continue;
    }
    const status = typeof parsed.status === "string" ? parsed.status : "";
    const region = typeof parsed.region === "string" && parsed.region ? parsed.region : regionDir;
    if (status === "authenticated") return { state: "authenticated", region };
    if (status === "authorizing") return { state: "authorizing", region };
  }
  return { state: "signed-out" };
}
