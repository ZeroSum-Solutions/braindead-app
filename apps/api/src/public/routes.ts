// Anonymous booking and self-service routes (public-intake.md P-2..P-11, booking-self-service.md BS-4..BS-10).
import { Hono, type Context } from "hono";
import { NotFound, ValidationFailed } from "@zs/contracts";
import {
  createManageSession, createPublicSession, verifyBookingKey, verifyManageToken,
  type BookingKeySecrets, type EdgeDependencies,
} from "@zs/core";
import type { AppEnv } from "../app.js";
import { jsonBody } from "../routes/request.js";
import { bookerAssets } from "./assets.js";
import { createClientAddress, type ClientIpConfig } from "./client-ip.js";
import { admitLimit, callerBucket, limitBody, noStore } from "./http.js";
import { createMemoryRateLimiter, DEFAULT_RATE_LIMITS, type RateLimiter, type RateLimits } from "./limiter.js";

export type BotCheck = (input: { token: string | null; address: string }) => Promise<boolean>;
export const allowAllBots: BotCheck = async () => true;
export const PUBLIC_BODY_LIMIT = 8 * 1024;
export interface PublicIntakeConfig {
  readonly keySecrets: BookingKeySecrets; readonly publicBaseUrl: string;
  readonly clientIp?: ClientIpConfig; readonly limits?: Partial<RateLimits>;
  readonly limiter?: RateLimiter; readonly botCheck?: BotCheck;
}
export class RateLimited extends Error {
  constructor(readonly retryAfterSeconds: number) { super("Too many requests"); }
}

export function publicRoutes(
  edge: EdgeDependencies, config: PublicIntakeConfig, requestEdge: (c: Context<AppEnv>) => EdgeDependencies,
) {
  const limits: RateLimits = { ...DEFAULT_RATE_LIMITS, ...config.limits };
  const limiter = config.limiter ?? createMemoryRateLimiter(edge.clock);
  const botCheck = config.botCheck ?? allowAllBots;
  const resolveIp = createClientAddress(config.clientIp);

  const admit = async (c: Context<AppEnv>, kind: "read" | "write") => {
    const { address, bucket } = callerBucket(c, resolveIp);
    const ref = verifyBookingKey(config.keySecrets, c.req.param("key") ?? "");
    const rule = kind === "write" ? limits.addressWrites : limits.addressReads;
    const charges = [{ key: `address-${kind}:${bucket}`, rule }];
    if (ref && kind === "write") charges.push({ key: `tenant-write:${ref.tenantId}`, rule: limits.tenantWrites });
    await admitLimit(limiter, edge, c, charges);
    if (!ref) throw new NotFound();
    return { address, session: createPublicSession(requestEdge(c), ref) };
  };
  const admitManage = async (c: Context<AppEnv>, kind: "read" | "write") => {
    const { bucket } = callerBucket(c, resolveIp);
    const token = c.req.param("token") ?? "", ref = verifyManageToken(config.keySecrets, token);
    const valid = ref !== null && edge.clock.now().getTime() < ref.expiresAt * 1000;
    const rule = kind === "write" ? limits.addressWrites : limits.addressReads;
    const charges = !valid ? [{ key: `manage-forged:${bucket}`, rule: limits.addressWrites }] : [
      { key: `manage-${kind}:${ref.tenantId}:${ref.bookingId}`, rule },
      { key: `address-${kind}:${bucket}`, rule },
      ...(kind === "write" ? [{ key: `tenant-write:${ref.tenantId}`, rule: limits.tenantWrites }] : []),
    ];
    await admitLimit(limiter, edge, c, charges);
    const handle = createManageSession(requestEdge(c), config.keySecrets, config.publicBaseUrl).open(token);
    if (!handle) throw new NotFound();
    return handle;
  };
  const managePost = (op: "cancel" | "reschedule") => async (c: Context<AppEnv>) => {
    const handle = await admitManage(c, "write");
    return c.json(await handle[op](await jsonBody(c), c.req.header("Idempotency-Key")));
  };

  const api = new Hono<AppEnv>().use("*", noStore).use("*", limitBody(PUBLIC_BODY_LIMIT))
    .get("/pages/:key", async (c) => c.json(await (await admit(c, "read")).session.getPage()))
    .get("/pages/:key/slots", async (c) => c.json(await (await admit(c, "read")).session.findSlots(c.req.query())))
    .post("/pages/:key/requests", async (c) => {
      const { address, session } = await admit(c, "write"), body = await jsonBody(c);
      const token = body && typeof body === "object" && "botToken" in body && typeof body.botToken === "string"
        ? body.botToken : null;
      if (!(await botCheck({ token, address }))) throw new ValidationFailed("Bot check failed");
      return c.json(await session.request(body, c.req.header("Idempotency-Key")), 201);
    })
    .get("/manage/:token", async (c) => c.json(await (await admitManage(c, "read")).view()))
    .get("/manage/:token/slots", async (c) => c.json(await (await admitManage(c, "read")).slots(c.req.query())))
    .post("/manage/:token/cancel", managePost("cancel"))
    .post("/manage/:token/reschedule", managePost("reschedule"));

  const a = bookerAssets();
  const htmlFor = (ok: unknown, hit: string, headers: Record<string, string>) =>
    (c: Context) => c.html(ok ? hit : a.missingHtml, ok ? 200 : 404, headers);
  const site = new Hono()
    .get("/book/:key", (c) => htmlFor(verifyBookingKey(config.keySecrets, c.req.param("key")), a.pageHtml, a.pageHeaders)(c))
    .get("/booker.js", (c) => c.body(a.bookerJs, 200, a.scriptHeaders))
    .get("/booker.css", (c) => c.body(a.bookerCss, 200, a.styleHeaders))
    .get("/embed.js", (c) => c.body(a.embedJs, 200, a.scriptHeaders))
    .get("/manage/:token", (c) => htmlFor(verifyManageToken(config.keySecrets, c.req.param("token")), a.manageHtml, a.manageHeaders)(c))
    .get("/manage.js", (c) => c.body(a.manageJs, 200, a.scriptHeaders));
  return { api, site };
}
