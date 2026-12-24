// approvals.md A-18 over HTTP as zs_runtime.
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { alertDeviceOutputSchema, alertDeviceRemovedOutputSchema, alertStatusSchema } from "@zs/contracts";
import { parseServerEnv } from "../src/config.js";
import { api, BASE_ENV, checkBadEnv, expectErr } from "./api-test-kit.js";
import { appOnDatabase, createApiHarness, signedInMember, type ApiHarness, type MemberSetup } from "./helpers.js";

const point = () => { const e = createECDH("prime256v1"); return e.generateKeys().toString("base64url"); };
const publicKey = point();
const phone = () => ({ endpoint: `https://web.push.apple.com/${randomUUID()}`, keys: { p256dh: point(), auth: randomBytes(16).toString("base64url") } });
let h: ApiHarness, staff: MemberSetup;
beforeAll(async () => { h = await createApiHarness({ alerts: { publicKey } }); staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff"); });
afterAll(async () => { await h?.close(); });

it("lets an owner turn alerts on and off, and keeps staff and tenants apart", async () => {
  const [a, s, b] = [h.a, staff, h.b].map((m) => api(h.app, m.token, "/v1/alerts")), p = phone(), key = randomUUID();
  expect((await a!.get("")).body).toEqual({ publicKey, devices: [] });
  const on = await a!.post("/devices", p, { key }), { id } = alertDeviceOutputSchema.parse(on.body).result;
  expect(on.status).toBe(201);
  expect((await a!.post("/devices", p, { key })).body).toEqual(on.body);
  const status = await a!.get("");
  expect(alertStatusSchema.parse(status.body).devices.map((d) => d.id)).toEqual([id]);
  for (const secret of [p.endpoint, p.keys.p256dh, p.keys.auth]) expect(JSON.stringify([on.body, status.body])).not.toContain(secret);
  expectErr(await a!.post("/devices", { ...p, endpoint: "https://169.254.169.254/latest" }), 400, "ValidationFailed");
  expectErr(await a!.post("/devices", p, { key: null }), 400, "ValidationFailed");
  expectErr(await s!.get(""), 403, "Forbidden"); expectErr(await s!.post("/devices", p), 403, "Forbidden");
  expectErr(await s!.del(`/devices/${id}`, { key: randomUUID() }), 403, "Forbidden");
  expect((await b!.get("")).body).toEqual({ publicKey, devices: [] });
  expect((await b!.del(`/devices/${id}`, { key: randomUUID() })).body).toMatchObject({ result: { removed: false } });
  expect(alertDeviceRemovedOutputSchema.parse((await a!.del(`/devices/${id}`, { key: randomUUID() })).body).result).toEqual({ id, removed: true });
  expect((await a!.get("")).body).toEqual({ publicKey, devices: [] });
});

it("offers nothing while the server has no key, and refuses a key that is not one", async () => {
  const off = api(appOnDatabase(h.database.db), h.a.token, "/v1/alerts");
  expect((await off.get("")).body).toEqual({ publicKey: null, devices: [] });
  expectErr(await off.post("/devices", phone()), 404, "NotFound");
  expect([parseServerEnv(BASE_ENV).alerts, parseServerEnv({ ...BASE_ENV, WEB_PUSH_PUBLIC_KEY: publicKey }).alerts]).toEqual([null, { publicKey }]);
  checkBadEnv(parseServerEnv, BASE_ENV, [[{ WEB_PUSH_PUBLIC_KEY: "" }, "WEB_PUSH_PUBLIC_KEY"], [{ WEB_PUSH_PUBLIC_KEY: `${publicKey}=` }, "WEB_PUSH_PUBLIC_KEY"],
    [{ WEB_PUSH_PUBLIC_KEY: `B${"A".repeat(85)}B` }, "WEB_PUSH_PUBLIC_KEY"]]);
});
