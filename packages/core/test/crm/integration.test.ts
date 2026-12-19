import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createTwoTenantFixture, withTestDatabase } from "@zs/db/testing";
import { bookingHandlers, createDispatcher, createOrFindContact, crmHandlers, type DispatchContext } from "../../src/index.js";
import { contactCommand, NOW } from "./helpers.js";

it("C-23/C-24: creates a contact through the registered handler and runtime database", async () => {
  await withTestDatabase(async (database) => {
    const fixture = await createTwoTenantFixture(database);
    const tenantId = fixture.a.tenantId;
    const contactId = randomUUID();
    const pipelineId = randomUUID();
    const command = contactCommand(tenantId, { contactId, displayName: "Example Person", email: "person@example.test" });
    const dispatch = createDispatcher({ ...bookingHandlers, ...crmHandlers });
    const ctx: DispatchContext = {
      tenantId, actor: { tenantId, id: randomUUID() }, db: database.db, clock: { now: () => new Date(NOW) },
      config: {}, generateId: randomUUID,
      resolveApproval: async () => ({
        tenantId, actorId: ctx.actor.id, actionType: command.actionType,
        target: command.target, payload: command.payload, approvalReference: command.approvalReference,
      }),
    };
    const actual = await createOrFindContact(command, {
      dispatch: async (parsed) => {
        await fixture.service(async (tx) => {
          await tx.query("INSERT INTO crm_pipelines (tenant_id,id,name) VALUES ($1,$2,'Example pipeline')", [tenantId, pipelineId]);
          await tx.query("INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position) VALUES ($1,$2,$3,'New',0),($1,$4,$3,'Won',1)",
            [tenantId, randomUUID(), pipelineId, randomUUID()]);
        });
        return dispatch(ctx, parsed);
      },
    });
    expect(actual.result).toMatchObject({ created: true, contact: { id: contactId, tenantId, email: "person@example.test" } });
    expect((await fixture.service((tx) => tx.query(
      "SELECT id,normalized_email FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [tenantId, contactId]))).rows)
      .toEqual([{ id: contactId, normalized_email: "person@example.test" }]);
  });
});
