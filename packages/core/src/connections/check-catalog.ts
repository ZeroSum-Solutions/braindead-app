// Connections A-8, C-6: owner-run read-only catalog check (`pnpm connections:check-catalog`).
import { COMPOSIO_CATALOG, type CatalogToolkit } from "./catalog.js";
import { ComposioError, type ComposioClient, type ComposioTool } from "./composio.js";

export type CatalogCheckProblem =
  | "slug_missing" | "slug_changed" | "wrong_toolkit" | "deprecated" | "version_missing" | "key_refused" | "rate_limited" | "unavailable";
export interface CatalogCheckResult {
  readonly toolkit: string; readonly name: string; readonly slug: string; readonly version: string;
  readonly problem: CatalogCheckProblem | null;
}
export interface CatalogCheckReport { readonly ok: boolean; readonly results: readonly CatalogCheckResult[] }

const metaProblem = (t: ComposioTool | null, slug: string, toolkit: string): CatalogCheckProblem | null =>
  !t ? "slug_missing" : t.slug !== slug ? "slug_changed" : t.toolkit !== toolkit ? "wrong_toolkit" : t.deprecated ? "deprecated" : null;

export async function checkComposioCatalog(
  client: Pick<ComposioClient, "getTool">, catalog: readonly CatalogToolkit[] = COMPOSIO_CATALOG, signal?: AbortSignal,
): Promise<CatalogCheckReport> {
  const results: CatalogCheckResult[] = [];
  for (const tk of catalog) {
    const entries = [
      { name: "identity", slug: tk.identity.slug, version: tk.identity.version },
      ...tk.tools.map(({ name, slug, version }) => ({ name, slug, version })),
    ];
    for (const entry of entries) {
      let problem: CatalogCheckProblem | null;
      try {
        const tool = await client.getTool(entry.slug, signal);
        problem = metaProblem(tool, entry.slug, tk.toolkit);
        if (!problem && !tool!.versions.includes(entry.version)) {
          const pinned = await client.getTool(entry.slug, signal, entry.version);
          problem = pinned?.version !== entry.version ? "version_missing" : metaProblem(pinned, entry.slug, tk.toolkit);
        }
      } catch (e) {
        if (!(e instanceof ComposioError)) throw e;
        problem = e.kind === "key_refused" || e.kind === "rate_limited" ? e.kind : "unavailable";
      }
      results.push({ toolkit: tk.toolkit, ...entry, problem });
    }
  }
  return { ok: results.every((r) => r.problem === null), results };
}
