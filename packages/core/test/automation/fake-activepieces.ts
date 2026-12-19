// In-process Activepieces catch-webhook stand-in (127.0.0.1 only), verified via verifyResendWebhook.
import { verifyResendWebhook } from "../../src/index.js";
import { readBody, replyJson, startHttpServer } from "../delivery/fakes.js";

export type FlowBehaviour = "accept" | "drop" | { respond: number } | { redirect: string } | { delay: number };
type FlowEvent = { webhookId: string; type: string;
  body: { id: string; type: string; tenantId: string; occurredAt: string; data: Record<string, unknown> } };
type Secrets = { current: string; previous?: string };
type FlowReq = { flowId: string; headers: Record<string, string | string[] | undefined>; raw: string };

export async function startFakeActivepieces(clock: { now(): Date }) {
  const flows = new Map<string, { secrets: Secrets; script: FlowBehaviour[]; seen: Map<string, FlowEvent> }>();
  const [received, unsigned] = [[] as FlowReq[], [] as FlowReq[]];
  const http = await startHttpServer(async (req, res) => {
    const match = /^\/api\/v1\/webhooks\/([A-Za-z0-9_-]+)$/.exec(req.url ?? "");
    const raw = await readBody(req);
    const flow = match ? flows.get(match[1]!) : undefined;
    if (!match || !flow || req.method !== "POST") return replyJson(res, 404, { message: "flow not found" });
    const r: FlowReq = { flowId: match[1]!, headers: req.headers, raw };
    received.push(r);
    const b = flow.script.shift() ?? "accept";
    if (b === "drop") return void req.socket.destroy();
    if (typeof b === "object" && "respond" in b) return void res.writeHead(b.respond).end();
    if (typeof b === "object" && "redirect" in b) return void res.writeHead(307, { location: b.redirect }).end();
    if (typeof b === "object" && "delay" in b) await new Promise((done) => setTimeout(done, b.delay));
    const hdr = (n: string) => { const v = req.headers[n]; return Array.isArray(v) ? v[0] : v; };
    const v = verifyResendWebhook({ secrets: flow.secrets, now: clock.now(), body: Buffer.from(raw),
      headers: { id: hdr("webhook-id"), timestamp: hdr("webhook-timestamp"), signature: hdr("webhook-signature") } });
    if (!v.ok) { unsigned.push(r); return void res.writeHead(401).end(); }
    const body = v.payload as FlowEvent["body"];
    if (!flow.seen.has(v.id)) flow.seen.set(v.id, { webhookId: v.id, type: body.type, body });
    replyJson(res, 200, {});
  });
  return {
    baseUrl: http.url, received: received as readonly FlowReq[], unsigned: unsigned as readonly FlowReq[],
    flow: (id: string, secrets: Secrets) => {
      flows.set(id, { secrets, script: [], seen: new Map() });
      return `${http.url}/api/v1/webhooks/${id}`;
    },
    setSecrets: (id: string, secrets: Secrets) => { flows.get(id)!.secrets = secrets; },
    queue: (id: string, ...items: FlowBehaviour[]) => { flows.get(id)!.script.push(...items); },
    events: (id: string) => [...(flows.get(id)?.seen.values() ?? [])],
    close: http.close,
  };
}
export type FakeActivepieces = Awaited<ReturnType<typeof startFakeActivepieces>>;
