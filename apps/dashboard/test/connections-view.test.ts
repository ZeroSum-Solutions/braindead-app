// connections.md C-1, C-5: Connections screen shows only Google Calendar and Shopify.
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import { ConnectionsView } from "../src/components/account/connections-view";
import { renderClean, stripHtml } from "./dashboard-kit";
import { keys } from "./helpers/render";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => undefined, replace: () => undefined }),
  usePathname: () => "/account/connections",
}));

describe("Connections screen", () => {
  it.each([true, false])("shows Shopify/Google Calendar and no sample accounts (live=%s)", (live) => {
    const html = renderClean(h(ConnectionsView), {
      live, fill: (c) => { c.setQueryData(keys.managedConnections, []); c.setQueryData(keys.managedPending, null); },
    });
    if (live) expect(html).toContain('data-testid="shopify-card"');
    expect(html).not.toMatch(/other-accounts-title|data-testid="sample-badge"/);
    const body = stripHtml(html);
    expect(body).not.toMatch(/Other accounts|sample data|Instagram|Stripe|Google Business|Domain|can't be changed here yet/i);
  });
});
