// Anonymous connections callback and status routes (connections.md C-5).
import { CONNECT_ATTEMPT_HEADER, CONNECT_BROWSER_KEY_HEADER, CONNECT_GRANT_HEADER } from "@zs/contracts";
import { Hono, type Context } from "hono";
import {
  apiErrorBody, createConnectionsCallback, type ConnectionLimiter, type ConnectionsQuotaReport,
  type ConnectionStateSecrets, type ConnectorPort, type EdgeDependencies, type ShopifyPort,
} from "@zs/core";
import type { AppEnv } from "../app.js";
import type { ClientIpConfig } from "./client-ip.js";
import { CALLBACK_HEADERS, callbackRedirect } from "./http.js";

export interface ConnectionsApiConfig {
  readonly connector: ConnectorPort; readonly stateSecrets: ConnectionStateSecrets; readonly returnUrl: string;
  readonly limiter?: ConnectionLimiter; readonly reportQuota?: (event: ConnectionsQuotaReport) => void;
  readonly shopify?: ShopifyPort; readonly orderReplies: boolean; readonly clientIp?: ClientIpConfig; readonly embeddedAddressSecret?: string | null;
  readonly report?: (event: {
    readonly route: "callback" | "status"; readonly outcome: string; readonly tenantId?: string; readonly connectionId?: string;
  }) => void;
}
const MAX_QUERY_VALUE = 2048;

export function connectionsCallbackRoutes(config: ConnectionsApiConfig, requestEdge: (c: Context<AppEnv>) => EdgeDependencies) {
  const answer = async (c: Context<AppEnv>, route: "callback" | "status") => {
    const callback = createConnectionsCallback(requestEdge(c));
    const query = (name: string) => {
      const value = c.req.query(name);
      return value !== undefined && value.length <= MAX_QUERY_VALUE ? value : undefined;
    };
    const input = {
      attempt: c.req.header(CONNECT_ATTEMPT_HEADER), browserKey: c.req.header(CONNECT_BROWSER_KEY_HEADER),
      accountId: query("connected_account_id"), sessionUri: query("session_uri"),
    };
    const outcome = await (route === "callback" ? callback.callback(input, c.var.signal) : callback.status(input, c.var.signal));
    config.report?.({
      route, outcome: outcome.kind === "error" ? `error:${outcome.reason}` : outcome.kind,
      ...(outcome.tenantId === undefined ? {} : { tenantId: outcome.tenantId }),
      ...(outcome.connectionId === undefined ? {} : { connectionId: outcome.connectionId }),
    });
    if (outcome.kind === "invalid")
      return c.json(apiErrorBody("ValidationFailed", "Invalid connection attempt"), 400, CALLBACK_HEADERS);
    if (outcome.kind === "error")
      return callbackRedirect(c, config.returnUrl, { connection: "error", reason: outcome.reason });
    return callbackRedirect(
      c, config.returnUrl, { connection: outcome.kind },
      outcome.kind === "confirm" ? [CONNECT_GRANT_HEADER, outcome.grant] : undefined,
    );
  };
  return new Hono<AppEnv>()
    .get("/oauth/connections/callback", (c) => answer(c, "callback"))
    .get("/oauth/connections/callback/status", (c) => answer(c, "status"));
}
