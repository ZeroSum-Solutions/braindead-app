import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { billingPlanSchema, redeemTesterCodeResponseSchema } from "@zs/contracts";
import { markSelfSignup, testerCodeHash } from "@zs/core";
import { call, expectErr, NOW, rows, signedInMember, svc, useHarness } from "./setup/t11-helpers.js";

const getH = useHarness();
const PATH = "/v1/billing/plan/tester-code", DAY = 86_400_000;
const at = (ms: number) => new Date(Date.parse(NOW) + ms).toISOString();
const issue = async (code: string, email: string) => svc(getH(),
  "INSERT INTO tester_codes (id,code_hash,bound_email,batch,expires_at,approved_by,created_by,created_at) VALUES ($1,$2,$3,'friends-1',$4,'Dana','Dana',$5)",
  [randomUUID(), testerCodeHash(code), email, at(30 * DAY), NOW]);
const redeem = (token: string | undefined, body: unknown, key: string | null = randomUUID()) =>
  call(getH().app, "POST", PATH, { ...(token ? { token } : {}), ...(key ? { key } : {}), body });

it("redeems a tester code over HTTP for the invited owner only, with one refusal for every wrong code (PL-29)", async () => {
  const h = getH(), code = "ABCDEFGHJKLMNPQR";
  for (const m of [h.a, h.b]) await h.fixture.service((tx) => markSelfSignup(tx, { tenantId: m.tenantId, now: new Date(NOW) }));
  await issue(code, h.a.email);
  const staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
  expectErr(await redeem(undefined, { code }), 401, "Unauthorized");
  expectErr(await redeem(staff.token, { code }), 403, "Forbidden");
  expectErr(await redeem(h.a.token, { code }, null), 400, "ValidationFailed");
  for (const body of [{ code: "ABCDEFGHJKLMNPQ1" }, { code, plan: "pro" }, { code, grantedUntil: at(90 * DAY) }, {}])
    expect(JSON.stringify(expectErr(await redeem(h.a.token, body), 400, "ValidationFailed"))).not.toMatch(/ABCDEFGH/);
  const [foreign, unknown] = [await redeem(h.b.token, { code }), await redeem(h.b.token, { code: "ZZZZZZZZZZZZZZZZ" })];
  expect(expectErr(foreign, 409, "Conflict", "tester_code_invalid")).toEqual(expectErr(unknown, 409, "Conflict"));

  const key = randomUUID(), ok = await redeem(h.a.token, { code: "abcd-efgh jklm-npqr" }, key);
  expect([ok.status, redeemTesterCodeResponseSchema.parse(ok.body).result]).toEqual([201, { plan: "solo", grantedUntil: at(14 * DAY) }]);
  expect((await redeem(h.a.token, { code }, key)).body).toEqual(ok.body);
  expectErr(await redeem(h.a.token, { code }), 409, "Conflict", "tester_code_used");
  const view = async (token: string) => billingPlanSchema.parse((await call(h.app, "GET", "/v1/billing/plan", { token })).body);
  expect((await view(h.a.token)).grant).toEqual({ source: "tester", plan: "solo", grantedUntil: at(14 * DAY) });
  expect((await view(h.b.token)).grant).toBeUndefined();
  expect(await rows(h, "SELECT bound_email, redeemed_by_tenant FROM tester_codes")).toEqual([{ bound_email: null, redeemed_by_tenant: h.a.tenantId }]);
});

it("stops a tenant's tries at 10 an hour and leaves the other tenant's alone", async () => {
  const h = getH(), left = 10 - 2; // h.b used two above
  for (let i = 0; i < left; i += 1) expectErr(await redeem(h.b.token, { code: "ZZZZZZZZZZZZZZZZ" }), 409, "Conflict", "tester_code_invalid");
  const stopped = await redeem(h.b.token, { code: "ZZZZZZZZZZZZZZZZ" });
  expectErr(stopped, 429, "RateLimited");
  expect(Number(stopped.headers.get("Retry-After"))).toBe(3600);
  expectErr(await redeem(h.a.token, { code: "ZZZZZZZZZZZZZZZZ" }), 409, "Conflict", "tester_code_used");
});
