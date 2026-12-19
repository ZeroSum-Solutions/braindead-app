// Session-derived identity and tenant isolation across shell/account code.
import { readFileSync } from "node:fs";
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { accountLabel, ROLE_LABEL } from "../src/components/shell/account-menu";
import { Brand, brandMark } from "../src/components/shell/app-shell";
import { SIGN_IN_TITLE } from "../src/components/shell/sign-in-view";
import { DEMO_BUSINESS, DEMO_OWNER, DEMO_STAFF } from "../src/lib/api/demo/seed";
import { greetingLine } from "../src/lib/greeting";
import { PRODUCT_NAME } from "../src/lib/product";
import { demoSession, sessionFromBody } from "../src/lib/session";
import manifest from "../src/app/manifest";
import { NY, stripComments, TENANT_ID } from "./fixture-kit";

const html = (node: ReturnType<typeof h>) => stripComments(renderToString(node));

describe("signed-in identity", () => {
  it("resolves demo/live session, brand, account labels, greetings, and neutral manifest", () => {
    const owner = demoSession({ currentActor: () => ({ role: "owner", userId: DEMO_OWNER.userId }) });
    const staff = demoSession({ currentActor: () => ({ role: "staff", userId: DEMO_STAFF.userId }) });
    expect([owner, staff]).toMatchObject([
      { status: "signed_in", role: "owner", businessName: DEMO_BUSINESS, email: DEMO_OWNER.email },
      { status: "signed_in", role: "staff", userId: DEMO_STAFF.userId, businessName: DEMO_BUSINESS, email: DEMO_STAFF.email }]);
    const signedIn = html(h(Brand, { identity: { email: "sam@example.com", role: "owner", businessName: "Corner Bakery" } }));
    const morning = Date.parse("2026-10-22T13:00:00.000Z");
    expect([
      accountLabel({ email: "sam@example.com", role: "staff", businessName: "Corner Bakery" }), ROLE_LABEL.owner,
      signedIn.includes("Corner Bakery"), signedIn.includes(">CB<"), html(h(Brand, { identity: null })).includes(PRODUCT_NAME),
      brandMark("Halden & Rowe Fine Jewelry"), brandMark("  "),
      sessionFromBody({ tenantId: TENANT_ID, userId: "u-1", role: "owner" }), accountLabel({ role: "owner" }),
      html(h(Brand, { identity: { role: "owner" } })).includes(PRODUCT_NAME),
      sessionFromBody({ tenantId: TENANT_ID, userId: "u-1", role: "staff",
        businessName: "Corner Bakery", email: "sam@example.com", extra: 1 }),
      sessionFromBody({ tenantId: TENANT_ID, role: "owner" }),
      greetingLine(morning, NY), greetingLine(morning, "America/Los_Angeles"),
      greetingLine(Date.parse("2026-10-22T23:00:00.000Z"), NY), greetingLine(null, "UTC"), SIGN_IN_TITLE, manifest().name,
    ]).toEqual([
      "sam@example.com, Staff · Corner Bakery", "Owner", true, true, true, "HR", "ZS",
      { status: "signed_in", tenantId: TENANT_ID, userId: "u-1", role: "owner" }, "Owner", true,
      { status: "signed_in", tenantId: TENANT_ID, userId: "u-1", role: "staff", businessName: "Corner Bakery", email: "sam@example.com" },
      { status: "unavailable" }, "Good morning.", "Good morning.", "Good evening.", "Hello.", "Sign in", PRODUCT_NAME]);
    expect(JSON.stringify(manifest())).not.toMatch(/Halden|Rowe|Jewel/);
  });

  it("keeps the demo tenant and default NY zone out of shared shell and account code", () => {
    for (const file of ["src/app/layout.tsx", "src/app/manifest.ts", "src/app/not-found.tsx",
      "src/components/shell/account-menu.tsx", "src/components/shell/app-shell.tsx", "src/components/shell/sign-in-view.tsx",
      "src/components/account/settings-view.tsx", "src/components/account/plan-view.tsx"]) {
      const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
      expect(source, file).not.toMatch(/Halden|Rowe|Mara|Jewel|\bOWNER\b/);
      expect(source, file).not.toMatch(/(?:defaultValue=|formatDay\()[^\n]*America\/New_York/);
    }
  });
});
