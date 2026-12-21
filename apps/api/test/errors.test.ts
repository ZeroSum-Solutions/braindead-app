import { randomUUID } from "node:crypto";
import { HTTPException } from "hono/http-exception";
import { describe, expect, it } from "vitest";
import { apiErrorBodySchema } from "@zs/contracts";
import { createApp, createHs256Verifier } from "../src/app.js";
import { clock, SECRET } from "./helpers.js";

const unused = () => Promise.reject(new Error("unused"));
const app = createApp({ verifier: createHs256Verifier(SECRET, { clock }), sessionCheck: { isLive: unused }, clock,
  db: { tenant: unused, withoutTenant: unused }, generateId: randomUUID, config: { allowedOrigins: [] } });
app.get("/test/http-exception/:status", (c) => {
  throw new HTTPException(Number(c.req.param("status")) as 400, { message: "From middleware" });
});
describe("HTTPException mapping", () => {
  it.each([[400, "ValidationFailed"], [401, "Unauthorized"], [403, "Forbidden"], [404, "NotFound"],
    [409, "Conflict"], [413, "ValidationFailed"], [429, "ValidationFailed"]])("keeps %i as %s", async (status, code) => {
    const res = await app.request(`/test/http-exception/${status}`);
    expect([res.status, res.headers.get("WWW-Authenticate"), apiErrorBodySchema.parse(await res.json()).error])
      .toEqual([status, status === 401 ? "Bearer" : null, { code, message: "From middleware", details: {} }]);
  });
  it("maps 5xx HTTPException to generic 500 Internal", async () => {
    const res = await app.request("/test/http-exception/503");
    expect([res.status, apiErrorBodySchema.parse(await res.json()).error.code]).toEqual([500, "Internal"]);
  });
});
