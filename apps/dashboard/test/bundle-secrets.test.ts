import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findBundleLeaks, secretValues } from "../scripts/bundle-secrets";

const dirs: string[] = [];
const build = (files: Record<string, string>) => {
  const dir = mkdtempSync(path.join(tmpdir(), "zs-bundle-")); dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); writeFileSync(path.join(dir, name), text);
  }
  return dir;
};
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const b64 = (text: string) => Buffer.from(text).toString("base64url");
const jwt = [b64('{"alg":"HS256"}'), b64('{"sub":"owner","role":"authenticated"}'), b64("signature-value-here")].join(".");
const secret = ["synthetic", "bundle", "x".repeat(24)].join("-");

describe("bundle secret check", () => {
  it("detects leaked JWTs/secrets in shipped JS/HTML/RSC, ignores server code, and collects all secret env vars", () => {
    expect([
      findBundleLeaks(build({ "static/chunks/app.js": "console.log('hi')", "server/app/index.html": "<html></html>" }), [secret]),
      findBundleLeaks(build({ "static/chunks/app/layout.js": `let t="${jwt}";` }), []),
      findBundleLeaks(build({ "static/chunks/a.js": "", "server/app/calendar.rsc": `0:${secret}`,
        "server/app/index.html": `<script>${secret}</script>` }), [secret]).map((l) => l.kind),
      findBundleLeaks(build({ "static/chunks/a.js": "",
        "server/app/api/[...path]/route.js": `process.env.ZS_API_TOKEN ?? "${secret}"` }), [secret]),
      secretValues({ ZS_API_TOKEN: jwt, JWT_SECRET: secret, ZS_BUNDLE_SECRETS: `short\n${secret}x` }),
      secretValues({ SUPABASE_ANON_KEY: `${secret}-anon` }),
      secretValues({ DASHBOARD_SIGN_IN_LIMITER_SECRET: `${secret}-dash`, SIGN_IN_LIMITER_SECRET: `${secret}-api`,
        SIGN_IN_LIMITER_PREVIOUS_SECRET: `${secret}-old` }),
    ]).toEqual([[], [{ file: path.join("static", "chunks", "app", "layout.js"), kind: "jwt" }], ["secret", "secret"], [],
      [jwt, secret, `${secret}x`], [`${secret}-anon`], [`${secret}-dash`, `${secret}-api`, `${secret}-old`]]);
    expect(() => findBundleLeaks(build({}), [])).toThrow(/build first/);
  });
});
