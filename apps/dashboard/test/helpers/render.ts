import { QueryClient, QueryClientProvider, type QueryKey } from "@tanstack/react-query";
import { createElement as h, type ReactElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { ToastProvider } from "../../src/components/ui/toast";
import { createApi, type ApiRuntime } from "../../src/lib/api";
import { createDemoAdapter, type DemoApi } from "../../src/lib/api/demo/adapter";
import { DEMO_TENANT_ID } from "../../src/lib/api/demo/seed";
import { ApiProvider } from "../../src/lib/api/react";
import { scopeKeys, type ScopedKeys } from "../../src/lib/queries";
import { SessionProvider } from "../../src/lib/session";

export const keys = scopeKeys(DEMO_TENANT_ID);
export interface RenderOptions { fill?: (client: QueryClient) => void; staff?: boolean; live?: boolean }
export function newRuntime(): ApiRuntime { return createApi({ mode: "demo" }); }
const wrap = (runtime: ApiRuntime, client: QueryClient, node: ReactNode) => renderToString(h(ApiProvider, { runtime, children: null },
    h(QueryClientProvider, { client }, h(SessionProvider, null, h(ToastProvider, null, node)))));
export function renderScreen(node: ReactNode, { fill = () => undefined, staff = false, live = false }: RenderOptions = {}): string {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retryOnMount: false } } });
  fill(client); const runtime = newRuntime(); if (staff) runtime.demo!.actAs("staff");
  return wrap(live ? { ...runtime, mode: "live" } : runtime, client, node);
}
export function failQuery(client: QueryClient, queryKey: QueryKey, error: Error) {
  client.getQueryCache().build(client, { queryKey }).setState({
    data: undefined, dataUpdateCount: 0, dataUpdatedAt: 0, error, errorUpdateCount: 1, errorUpdatedAt: Date.now(),
    fetchFailureCount: 1, fetchFailureReason: error, fetchMeta: null, isInvalidated: false, status: "error", fetchStatus: "idle", });
}
export async function demoApp(now = new Date()) { const api = createDemoAdapter({ clock: { now: () => now } });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } } });
  const runtime = { api, mode: "demo", demo: api } as unknown as ApiRuntime;
  const render = (el: ReactElement) => wrap(runtime, queryClient, el).replaceAll("<!-- -->", "");
  return { api: api as DemoApi, queryClient, keys: scopeKeys(DEMO_TENANT_ID), render };
}
export type DemoApp = Awaited<ReturnType<typeof demoApp>>;
export type { ScopedKeys };
