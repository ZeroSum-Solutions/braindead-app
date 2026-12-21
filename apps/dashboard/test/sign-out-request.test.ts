import { describe, expect, it } from "vitest";
import { requestSignOut } from "../src/lib/session";

const fakeFetch = (answer: () => Promise<Response>) => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => { calls.push({ url: String(url), init }); return answer();
  }) as typeof fetch;
  return { impl, calls };
};

describe("requestSignOut", () => { it("posts /api/sign-out with same-origin cookies and returns true on 204", async () => {
    const fake = fakeFetch(async () => new Response(null, { status: 204 }));
    expect([await requestSignOut(fake.impl), fake.calls.length, fake.calls[0]!.url]).toEqual([true, 1, "/api/sign-out"]);
    expect(fake.calls[0]!.init).toMatchObject({ method: "POST", credentials: "same-origin", cache: "no-store" });
  });

  it.each([502, 503, 500, 403, 405])("returns false on %i", async (status) => {
    expect(await requestSignOut(fakeFetch(async () => Response.json({ error: "unavailable" }, { status })).impl)).toBe(false);
  });

  it("returns false on network error", async () => {
    expect(await requestSignOut(fakeFetch(async () => { throw new TypeError("Failed to fetch"); }).impl)).toBe(false);
  });
});
