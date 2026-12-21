// Connections A-8, C-6: checks Composio catalog slugs and pinned versions without printing the key.
import { checkComposioCatalog, COMPOSIO_BASE_URL, createComposioClient } from "@zs/core";

export async function runCatalogCheck(input: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
  readonly write: (line: string) => void;
}): Promise<0 | 1 | 2> {
  const apiKey = input.env.COMPOSIO_API_KEY?.trim();
  if (!apiKey) { input.write("COMPOSIO_API_KEY is required (run it through zsvault run --env)"); return 2; }
  const baseUrl = input.env.COMPOSIO_BASE_URL?.trim() || COMPOSIO_BASE_URL;
  let parsed: URL;
  try { parsed = new URL(baseUrl); } catch { input.write("COMPOSIO_BASE_URL is not a URL"); return 2; }
  if (parsed.protocol !== "https:") { input.write("COMPOSIO_BASE_URL must be https"); return 2; }
  const report = await checkComposioCatalog(createComposioClient({ apiKey, baseUrl, ...(input.fetch ? { fetch: input.fetch } : {}) }));
  input.write(JSON.stringify(report, null, 2));
  return report.ok ? 0 : 1;
}
