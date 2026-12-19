// activepieces.md W-5, W-6, W-9: derived secrets, Standard Webhooks signatures and tokens.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  signAutomationToken, signingSecrets, signWebhookBody, verifyAutomationToken,
  verifyResendWebhook, webhookSignatureHeader, webhookSigningSecret,
} from "../../src/index.js";
import { KEY, OTHER_KEY } from "./helpers.js";

const [tenantId, endpointId, tokenId] = [randomUUID(), randomUUID(), randomUUID()];

it("derives per-tenant/endpoint/version whsec_ secrets, signs and rotates version+key (W-5, W-6)", () => {
  const s = webhookSigningSecret(KEY, tenantId, endpointId, 1);
  expect(s).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
  expect(webhookSigningSecret(KEY, tenantId.toUpperCase(), endpointId, 1)).toBe(s);
  for (const other of [webhookSigningSecret(KEY, tenantId, endpointId, 2), webhookSigningSecret(KEY, randomUUID(), endpointId, 1),
    webhookSigningSecret(KEY, tenantId, randomUUID(), 1), webhookSigningSecret(OTHER_KEY, tenantId, endpointId, 1)])
    expect(other).not.toBe(s);

  const [body, now] = [JSON.stringify({ id: "evt_1", type: "lead.created", data: { name: "Rowan" } }), new Date("2026-10-19T08:00:00Z")];
  const ts = Math.floor(now.getTime() / 1000);
  const check = (sig: string, raw = body) => verifyResendWebhook({
    secrets: { current: s }, headers: { id: "evt_1", timestamp: String(ts), signature: sig }, body: Buffer.from(raw), now,
  });
  const hdr = webhookSignatureHeader([s], "evt_1", ts, body);
  expect(check(hdr)).toMatchObject({ ok: true, id: "evt_1" });
  expect(check(hdr, `${body} `)).toMatchObject({ ok: false, reason: "bad_signature" });
  expect(check(signWebhookBody(webhookSigningSecret(KEY, tenantId, endpointId, 2), "evt_1", ts, body)))
    .toMatchObject({ ok: false, reason: "bad_signature" });

  expect(signingSecrets({ current: KEY }, tenantId, endpointId, { secretVersion: 2, previousVersion: null }))
    .toEqual([webhookSigningSecret(KEY, tenantId, endpointId, 2)]);
  const both = signingSecrets({ current: KEY, previous: OTHER_KEY }, tenantId, endpointId, { secretVersion: 2, previousVersion: 1 });
  expect(both).toHaveLength(4);
  expect(both).toContain(webhookSigningSecret(OTHER_KEY, tenantId, endpointId, 1));
  const multi = webhookSignatureHeader(both, "evt_2", 1_000, "{}");
  expect(multi.split(" ")).toHaveLength(4);
  for (const sec of both)
    expect(verifyResendWebhook({ secrets: { current: sec }, headers: { id: "evt_2", timestamp: "1000", signature: multi },
      body: Buffer.from("{}"), now: new Date(1_000_000) }).ok).toBe(true);
});

it("round-trips automation tokens under current/previous key and refuses swapped or malformed (W-9)", () => {
  const token = signAutomationToken(KEY, { tenantId, tokenId });
  expect(token).toMatch(/^zsap1_[A-Za-z0-9_-]{86}$/);
  expect([verifyAutomationToken({ current: KEY }, token), verifyAutomationToken({ current: OTHER_KEY }, token),
    verifyAutomationToken({ current: OTHER_KEY, previous: KEY }, token)]).toEqual([{ tenantId, tokenId }, null, { tenantId, tokenId }]);
  const bytes = Buffer.from(token.slice(6), "base64url");
  const swapped = Buffer.concat([Buffer.from(randomUUID().replaceAll("-", ""), "hex"), bytes.subarray(16)]);
  for (const bad of [`zsap1_${swapped.toString("base64url")}`, "", "zsap1_", token.slice(0, -1),
    `${token}A`, token.replace("zsap1_", "zsap2_"), token.toUpperCase()])
    expect(verifyAutomationToken({ current: KEY }, bad)).toBeNull();
});
