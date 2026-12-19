// Never seed a customer page from a contact list invalidated by a write.
import { createElement as h } from "react";
import { describe, expect, it } from "vitest";
import type { ContactRecord } from "../src/lib/api";
import { DEMO_TENANT_ID } from "../src/lib/api/demo/seed";
import { useContact } from "../src/lib/queries";
import { renderClean, uuid } from "./dashboard-kit";
import { keys } from "./helpers/render";

const customer: ContactRecord = {
  id: uuid(31), tenantId: DEMO_TENANT_ID, displayName: null, email: "maren@example.com",
  phone: null, consent: { email: null, sms: null }, createdAt: "2026-10-01T12:00:00.000Z", updatedAt: "2026-10-01T12:00:00.000Z",
};
const Name = () => {
  const c = useContact(customer.id);
  return h("p", null, c.data ? `shown:${c.data.email}` : "loading");
};
const render = (invalidate: boolean) => renderClean(h(Name), {
  fill: (c) => {
    c.setQueryData(keys.contacts(""), { pages: [{ items: [customer], nextCursor: null }], pageParams: [null] });
    if (invalidate) void c.invalidateQueries({ queryKey: keys.contactsAll, refetchType: "none" });
  },
});

describe("useContact", () => {
  it.each([[false, "shown:maren@example.com"], [true, "loading"]] as const)(
    "invalidated=%s renders %s", (invalidate, expected) => expect(render(invalidate)).toContain(expected),
  );
});
