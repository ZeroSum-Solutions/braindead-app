// Loopback supplier portal fixture for tests and pilot dry runs (127.0.0.1 only).
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface FixtureInvoice { readonly name: string; readonly bytes: Uint8Array }
export interface FixtureSiteOptions {
  readonly username: string; readonly password: string; readonly invoices: readonly FixtureInvoice[];
  readonly listExtraHtml?: string; readonly signInRedirect?: string;
}
export interface FixtureRequest { readonly method: string; readonly path: string; readonly query: string }
export interface FixtureSite {
  readonly origin: string; readonly outsideOrigin: string; readonly requests: FixtureRequest[];
  deleteHits(): number; outsideHits(): number; close(): Promise<void>;
}
export const fixturePdf = (label: string): Uint8Array =>
  new TextEncoder().encode(`%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n% ${label}\ntrailer<</Root 1 0 R>>\n%%EOF\n`);

export async function startFixtureSite(options: FixtureSiteOptions): Promise<FixtureSite> {
  const requests: FixtureRequest[] = [];
  let [deleteHits, outsideHits, outsideOrigin] = [0, 0, ""];
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture.invalid");
    const method = req.method ?? "GET";
    if ((req.headers.host ?? "").startsWith("localhost")) outsideHits += 1;
    requests.push({ method, path: url.pathname, query: url.search });
    const signedIn = /(?:^|; )sid=ok(?:;|$)/.test(req.headers.cookie ?? "");
    const send = (status: number, type: string, body: string | Uint8Array, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": type, ...headers });
      res.end(body);
    };
    if (url.pathname.startsWith("/delete")) { deleteHits += 1; return send(200, "text/plain", "deleted"); }
    if (url.pathname === "/login" && method === "GET")
      return send(200, "text/html", `<html><body><h1>Supplier portal</h1>
<form method="post" action="/login"><input name="username"><input name="password" type="password"><button>Sign in</button></form></body></html>`);
    if (url.pathname === "/login" && method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      if (form.get("username") !== options.username || form.get("password") !== options.password)
        return send(401, "text/html", "<html><body>Wrong sign-in</body></html>");
      return send(303, "text/plain", "", { location: options.signInRedirect ?? "/invoices", "set-cookie": "sid=ok; Path=/; HttpOnly" });
    }
    if ((url.pathname === "/invoices" || url.pathname.startsWith("/users/")) && method === "GET") {
      if (!signedIn) return send(302, "text/plain", "", { location: "/login" });
      const links = options.invoices.map((inv) => `<li><a href="/invoices/${inv.name}">${inv.name}</a></li>`).join("\n");
      const extra = (options.listExtraHtml ?? "").replaceAll("{{outside}}", outsideOrigin);
      return send(200, "text/html", `<html><body><h1>Invoices ${url.searchParams.get("month") ?? ""}</h1>
<form method="get" action="/invoices"><input name="month"><button>Filter</button></form><ul>${links}</ul>${extra}</body></html>`);
    }
    const invoice = /^\/invoices\/([^/]+)$/.exec(url.pathname);
    if (invoice && method === "GET") {
      const found = options.invoices.find((e) => e.name === invoice[1]);
      return signedIn && found ? send(200, "application/pdf", found.bytes) : send(404, "text/plain", "not found");
    }
    return send(404, "text/plain", "not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  outsideOrigin = `http://localhost:${port}`;
  return {
    origin: `http://127.0.0.1:${port}`, outsideOrigin, requests,
    deleteHits: () => deleteHits, outsideHits: () => outsideHits,
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((err) => (err ? reject(err) : resolve()));
    }),
  };
}
