// Test-only Shopify Admin GraphQL requested cost estimator (scalar=0, object=1, connection=2+page*node).
const TOKEN = /\s*(\.\.\.|[A-Za-z_$][\w$]*|[{}():,!]|"(?:[^"\\]|\\.)*"|-?\d+|\[|\]|=)/y;

export function requestedQueryCost(query: string, variables: Record<string, unknown> = {}): number {
  const t: string[] = []; TOKEN.lastIndex = 0; let m: RegExpExecArray | null;
  while (TOKEN.lastIndex < query.length && (m = TOKEN.exec(query)) !== null) t.push(m[1]!);
  if (TOKEN.lastIndex < query.trimEnd().length) throw new Error(`query-cost: cannot read the query at ${TOKEN.lastIndex}`);
  let i = 0; while (i < t.length && t[i] !== "{") i += 1;
  const size = (v: string) => { const raw = v.startsWith("$") ? variables[v.slice(1)] : Number(v);
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) throw new Error(`query-cost: no page size for ${v}`);
    return raw;
  };
  function selection(): number { if (t[i] !== "{") throw new Error("query-cost: expected {");
    i += 1; let total = 0;
    while (t[i] !== "}") { const name = t[i++]!; let page: number | null = null;
      if (t[i] === "(") { i += 1;
        while (t[i] !== ")") { const arg = t[i++]!; i += 1; const v = t[i++]!;
          if (arg === "first" || arg === "last") page = size(v);
          if (t[i] === ",") i += 1;
        }
        i += 1;
      }
      if (t[i] !== "{") continue;
      const inner = selection();
      total += page !== null ? 2 + page * inner : name === "pageInfo" ? 0 : name === "edges" ? inner : 1 + inner;
    }
    i += 1; return total;
  }
  return selection();
}
