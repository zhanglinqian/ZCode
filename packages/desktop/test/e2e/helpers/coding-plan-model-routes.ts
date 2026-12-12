/**
 * 官方套餐模型消息在数据面代理上的路径。
 *
 * 修复原因（2026-12-10，随上游 4.2.0 合并）：CLI 的 `official-coding-plan-gateway`
 * 把 `https://open.bigmodel.cn:443/api/anthropic/v1/messages` 改写为
 * `/api/v1/ultra/anthropic/v1/messages`，`https://api.z.ai:443/api/anthropic/v1/messages`
 * 改写为 `/api/v1/ultra-zai/anthropic/v1/messages`，再发往 `ZCODE_ENDPOINT_ORIGIN`。
 * 代理的 `path` 是精确匹配，只登记直连路径时网关请求会落到 `Unhandled E2E mock path`，
 * 表现为额度文案缺失等与产品无关的失败。直连路径必须保留：改写只对 https 且 host 与
 * 端口精确匹配的端点生效。
 */
export const BIGMODEL_MODEL_MESSAGE_HOST = "open.bigmodel.cn";
export const ZAI_MODEL_MESSAGE_HOST = "api.z.ai";

/** 直连官方端点时的模型消息路径。 */
export const DIRECT_MODEL_MESSAGE_PATH = "/api/anthropic/v1/messages";
/** 经官方套餐网关时的模型消息路径，按请求 host 区分。 */
export const GATEWAY_MODEL_MESSAGE_PATH_BY_HOST: ReadonlyMap<string, string> = new Map([
  [BIGMODEL_MODEL_MESSAGE_HOST, "/api/v1/ultra/anthropic/v1/messages"],
  [ZAI_MODEL_MESSAGE_HOST, "/api/v1/ultra-zai/anthropic/v1/messages"],
]);

/** 该 host 的模型消息请求可能使用的全部路径；直连路径在前。 */
export function modelMessagePathsForHost(host: string): readonly string[] {
  const gatewayPath = GATEWAY_MODEL_MESSAGE_PATH_BY_HOST.get(host);
  return gatewayPath ? [DIRECT_MODEL_MESSAGE_PATH, gatewayPath] : [DIRECT_MODEL_MESSAGE_PATH];
}

export function isModelMessagePath(pathname: string): boolean {
  return (
    pathname === DIRECT_MODEL_MESSAGE_PATH ||
    [...GATEWAY_MODEL_MESSAGE_PATH_BY_HOST.values()].includes(pathname)
  );
}

/**
 * 把一条「直连路径」的模型消息路由展开为「直连 + 该 host 的网关路径」两条，其余字段不变。
 * 非 BigModel / Z.ai 的 host 没有对应的网关改写，原样返回；非模型消息路径也原样返回。
 */
export function withModelMessageGatewayRoutes<Route extends { host: string; path: string }>(
  route: Route,
): Route[] {
  if (route.path !== DIRECT_MODEL_MESSAGE_PATH) return [route];
  const gatewayPath = GATEWAY_MODEL_MESSAGE_PATH_BY_HOST.get(route.host);
  return gatewayPath ? [route, { ...route, path: gatewayPath }] : [route];
}
