import { randomUUID } from "node:crypto";
import { parseSealPublicKey, sealRefreshToken } from "@zs/core";
import type { ApiHarness } from "./helpers.js";

export async function seedOutreachMailbox(harness: ApiHarness, tenantId: string, address: string, publicKey: string) {
  const id = randomUUID(), seal = parseSealPublicKey(publicKey);
  await harness.fixture.service(async (tx) => {
    await tx.query(
      `UPDATE business_profiles SET time_zone='America/Los_Angeles', legal_name='Zero Sum Solutions LLC',
         postal_address='{"line1":"1 Market St","city":"San Francisco","region":"CA","postalCode":"94105","country":"US"}'::jsonb
       WHERE tenant_id=$1`, [tenantId]);
    await tx.query(
      `INSERT INTO outreach_mailboxes
         (tenant_id,id,email,display_name,status,sealed_refresh_token,granted_scopes,daily_limit,created_at,updated_at)
       VALUES ($1,$2,$3,'Sam Sender','active',$4,'{}',20,now(),now())`,
      [tenantId, id, address, sealRefreshToken(seal, { tenantId, connectionId: id }, `fake-refresh-${address}`)]);
  });
  return id;
}

export const campaignBody = (mailboxId: string, change: Record<string, unknown> = {}) => ({
  name: "Spring outreach",
  steps: [
    { subject: "Quick idea for {{company}}", body: "Hi {{first_name}}, I help {{industry}} teams.", delayBusinessDays: 0 },
    { body: "Following up, {{first_name}}.", delayBusinessDays: 3 },
  ],
  window: { start: "08:00", end: "10:30" }, dailyCapPerMailbox: 5, mailboxIds: [mailboxId], ...change,
});
