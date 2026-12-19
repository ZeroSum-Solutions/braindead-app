// M5 Activepieces owner edge (W-1, W-2, W-5, W-9, W-14). Derived secrets are computed post-commit.
import {
  CONNECTION_CONNECT_ACTION, CONNECTION_DISCONNECT_ACTION, AUTOMATION_SCOPE_INFO,
  automationScopeListSchema, automationTokenListSchema, automationTokenSchema,
  automationTokenWithSecretSchema, automationUsageSchema, createAutomationTokenRequestSchema,
  createWebhookEndpointRequestSchema, idempotencyKeySchema, listWebhookDeliveriesQuerySchema,
  NotFound, replayWebhookDeliveryRequestSchema, revokeAutomationTokenRequestSchema,
  rotateWebhookSecretRequestSchema, TenantDenied, updateWebhookEndpointRequestSchema,
  uuidSchema, webhookDeliverySchema, webhookEndpointListSchema, webhookEndpointSchema,
  webhookEndpointWithSecretSchema,
  type AutomationScopeList, type AutomationToken, type AutomationTokenList, type AutomationTokenWithSecret,
  type AutomationUsage, type JsonValue, type WebhookDelivery, type WebhookDeliveryPage,
  type WebhookEndpoint, type WebhookEndpointList, type WebhookEndpointWithSecret,
} from "@zs/contracts";
import { validationError } from "../edge/errors.js";
import { derivedId } from "../edge/ids.js";
import { directDispatch, parseInput, type Authorize, type EdgeDependencies, type Principal } from "../edge/session.js";
import { requireMember } from "../members/access.js";
import { readTokenUsage } from "./hub.js";
import {
  CREATE_ENDPOINT_ACTION, CREATE_TOKEN_ACTION, INTEGRATION_ACTIONS, REPLAY_DELIVERY_ACTION,
  REVOKE_TOKEN_ACTION, ROTATE_ENDPOINT_ACTION, UPDATE_ENDPOINT_ACTION,
} from "./handlers.js";
import { signAutomationToken, webhookSigningSecret, type AutomationKeySecrets } from "./keys.js";
import {
  DELIVERY_COLUMNS, deliveryRecord, ENDPOINT_COLUMNS, endpointRecord, loadEndpoint,
  TOKEN_COLUMNS, tokenRecord, type DeliveryRow, type EndpointRow, type TokenRow,
} from "./records.js";
import { webhookUrlProblem, type UrlPolicy } from "./transport.js";
import { memberTx } from "./session-helpers.js";
import { actionCommand, clockNow, many } from "./worker-loop.js";

export interface AutomationEdgeConfig {
  readonly keySecrets: AutomationKeySecrets;
  readonly urlPolicy?: UrlPolicy;
}

const CONNECTION_ACTIONS: readonly string[] = [CONNECTION_CONNECT_ACTION, CONNECTION_DISCONNECT_ACTION];
/** W-1, C-16: integration and connection actions require a member holding `integrations`. */
export const integrationsAuthorize = (tenantId: string, actorId: string): Authorize => async (tx, binding) => {
  if (!INTEGRATION_ACTIONS.includes(binding.actionType) && !CONNECTION_ACTIONS.includes(binding.actionType))
    throw new TenantDenied();
  await requireMember(tx, tenantId, actorId, "integrations");
};

const TOKEN_LIST_LIMIT = 1_000;

export function createAutomationAdmin(deps: EdgeDependencies, config: AutomationEdgeConfig, principal: Principal) {
  const tenantId = uuidSchema.parse(principal.tenantId);
  const actorId = uuidSchema.parse(principal.actorId);
  const run = directDispatch(deps, tenantId, actorId, integrationsAuthorize(tenantId, actorId));
  const now = () => clockNow(deps.clock);
  const read = memberTx(deps, tenantId, actorId, "integrations");
  const checkUrl = (url: string | undefined) => {
    const problem = url === undefined ? null : webhookUrlProblem(url, config.urlPolicy);
    if (problem) throw validationError("Invalid request", [{ path: ["url"], message: `The URL is refused: ${problem}` }]);
  };
  const withSecret = (endpoint: WebhookEndpoint): WebhookEndpointWithSecret =>
    parseInput(webhookEndpointWithSecretSchema, {
      endpoint, signingSecret: webhookSigningSecret(config.keySecrets.current, tenantId, endpoint.id, endpoint.secretVersion),
    }, "result");
  const exec = async <T>(
    actionType: string, targetType: string, rawKey: unknown, targetId: string | undefined,
    payload: (id: string) => JsonValue, outSchema: Parameters<typeof parseInput<T>>[0],
  ): Promise<T> => {
    const key = parseInput(idempotencyKeySchema, rawKey, "Idempotency-Key");
    const id = targetId ?? derivedId(tenantId, key, targetType);
    const out = await run(actionCommand(tenantId, actionType, targetType, id, key, payload(id)));
    return parseInput(outSchema, out.result, "result");
  };

  return {
    principal: { tenantId, actorId } as Principal,
    async createEndpoint(body: unknown, key: unknown): Promise<WebhookEndpointWithSecret> {
      const req = parseInput(createWebhookEndpointRequestSchema, body);
      checkUrl(req.url);
      return withSecret(await exec(CREATE_ENDPOINT_ACTION, "webhook_endpoint", key, undefined,
        (endpointId) => ({ endpointId, ...req }), webhookEndpointSchema));
    },
    listEndpoints: (): Promise<WebhookEndpointList> => read(async (tx) => {
      const at = now();
      const rows = await many<EndpointRow>(tx,
        `SELECT ${ENDPOINT_COLUMNS} FROM webhook_endpoints WHERE tenant_id=$1 ORDER BY created_at, id`, [tenantId]);
      return parseInput(webhookEndpointListSchema, { items: rows.map((r) => endpointRecord(r, at)) }, "result");
    }),
    async updateEndpoint(endpointId: unknown, body: unknown, key: unknown): Promise<WebhookEndpoint> {
      const id = parseInput(uuidSchema, endpointId, "endpoint ID");
      const req = parseInput(updateWebhookEndpointRequestSchema, body);
      checkUrl(req.url);
      const entries = Object.entries({ endpointId: id, ...req }).filter(([, v]) => v !== undefined);
      return exec(UPDATE_ENDPOINT_ACTION, "webhook_endpoint", key, id,
        () => Object.fromEntries(entries) as JsonValue, webhookEndpointSchema);
    },
    async rotateEndpointSecret(endpointId: unknown, body: unknown, key: unknown): Promise<WebhookEndpointWithSecret> {
      const id = parseInput(uuidSchema, endpointId, "endpoint ID");
      const req = parseInput(rotateWebhookSecretRequestSchema, body);
      return withSecret(await exec(ROTATE_ENDPOINT_ACTION, "webhook_endpoint", key, id,
        () => ({ endpointId: id, ...req }), webhookEndpointSchema));
    },
    listDeliveries: (endpointId: unknown, query: unknown): Promise<WebhookDeliveryPage> => {
      const id = parseInput(uuidSchema, endpointId, "endpoint ID");
      const q = parseInput(listWebhookDeliveriesQuerySchema, query, "query");
      return read(async (tx) => {
        if (!(await loadEndpoint(tx, tenantId, id))) throw new NotFound();
        const rows = await many<DeliveryRow>(tx,
          `SELECT ${DELIVERY_COLUMNS} FROM webhook_deliveries
            WHERE tenant_id=$1 AND endpoint_id=$2 AND ($3::text IS NULL OR status=$3)
            ORDER BY created_at DESC, id LIMIT $4 OFFSET $5`,
          [tenantId, id, q.status ?? null, q.limit + 1, q.offset]);
        return {
          items: rows.slice(0, q.limit).map(deliveryRecord), limit: q.limit, offset: q.offset,
          nextOffset: rows.length > q.limit ? q.offset + q.limit : null, nextCursor: null,
        };
      });
    },
    async replayDelivery(deliveryId: unknown, body: unknown, key: unknown): Promise<WebhookDelivery> {
      const id = parseInput(uuidSchema, deliveryId, "delivery ID");
      parseInput(replayWebhookDeliveryRequestSchema, body);
      return exec(REPLAY_DELIVERY_ACTION, "webhook_delivery", key, id, () => ({ deliveryId: id }), webhookDeliverySchema);
    },
    async createToken(body: unknown, key: unknown): Promise<AutomationTokenWithSecret> {
      const { siteIds, ...legacy } = parseInput(createAutomationTokenRequestSchema, body);
      // Omit empty siteIds so pre-revision-4 idempotency payloads continue to match.
      const token = await exec(CREATE_TOKEN_ACTION, "automation_token", key, undefined,
        (tokenId) => ({ tokenId, ...legacy, ...(siteIds.length > 0 ? { siteIds } : {}) }), automationTokenSchema);
      return parseInput(automationTokenWithSecretSchema, {
        token, secret: signAutomationToken(config.keySecrets.current, { tenantId, tokenId: token.id }),
      }, "result");
    },
    listTokens: (): Promise<AutomationTokenList> => read(async (tx) => {
      const rows = await many<TokenRow>(tx,
        `SELECT * FROM (SELECT ${TOKEN_COLUMNS} FROM automation_tokens WHERE tenant_id=$1
          ORDER BY created_at DESC, id DESC LIMIT $2) newest ORDER BY created_at, id`, [tenantId, TOKEN_LIST_LIMIT]);
      return parseInput(automationTokenListSchema, { items: rows.map(tokenRecord) }, "result");
    }),
    listScopes: (): Promise<AutomationScopeList> =>
      read(async () => parseInput(automationScopeListSchema, AUTOMATION_SCOPE_INFO, "result")),
    tokenUsage: (tokenId: unknown): Promise<AutomationUsage> => {
      const id = parseInput(uuidSchema, tokenId, "token ID");
      return read(async (tx) => {
        const usage = await readTokenUsage(tx, tenantId, id, now());
        if (!usage) throw new NotFound();
        return parseInput(automationUsageSchema, usage, "result");
      });
    },
    async revokeToken(tokenId: unknown, body: unknown, key: unknown): Promise<AutomationToken> {
      const id = parseInput(uuidSchema, tokenId, "token ID");
      parseInput(revokeAutomationTokenRequestSchema, body);
      return exec(REVOKE_TOKEN_ACTION, "automation_token", key, id, () => ({ tokenId: id }), automationTokenSchema);
    },
  };
}
export type AutomationAdmin = ReturnType<typeof createAutomationAdmin>;
