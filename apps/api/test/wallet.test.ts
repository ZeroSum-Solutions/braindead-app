import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { walletSummarySchema } from "@zs/contracts";
import { creditWallet } from "@zs/core";
import { call, createApiHarness, NOW, signedInMember, type ApiHarness } from "./helpers.js";
import { expectErr, svc } from "./setup/t11-helpers.js";

let h: ApiHarness;
beforeAll(async () => { h = await createApiHarness(); });
afterAll(async () => h.close());
const wallet = (token: string) => call(h.app, "GET", "/v1/wallet", { token });
const EMPTY = { currency: "usd", balance: 0, reserved: 0, available: 0 };

describe("GET /v1/wallet (delivery.md D-4)", () => {
  it("shows empty wallet, credit/hold for A while B stays empty, refuses staff/anon", async () => {
    expect(walletSummarySchema.parse((await wallet(h.a.token)).body)).toEqual(EMPTY);
    await h.fixture.service((tx) => creditWallet(tx, {
      tenantId: h.a.tenantId, ledgerId: randomUUID(), amount: 1500, idempotencyKey: `credit:${randomUUID()}`, now: new Date(NOW),
    }));
    expect(walletSummarySchema.parse((await wallet(h.a.token)).body))
      .toEqual({ currency: "usd", balance: 1500, reserved: 0, available: 1500 });
    await svc(h, "UPDATE wallets SET reserved = 400 WHERE tenant_id=$1", [h.a.tenantId]);
    expect(walletSummarySchema.parse((await wallet(h.a.token)).body))
      .toEqual({ currency: "usd", balance: 1500, reserved: 400, available: 1100 });
    expect(walletSummarySchema.parse((await wallet(h.b.token)).body)).toEqual(EMPTY);
    const staff = await signedInMember(h.database, h.fixture, h.a.tenantId, "staff");
    expectErr(await wallet(staff.token), 403, "Forbidden");
    expect((await call(h.app, "GET", "/v1/wallet")).status).toBe(401);
  });
});
