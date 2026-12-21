import { describe, expect, it } from "vitest";
import { siteReleaseDigest } from "@zs/contracts";
import { noBlobs, plainSiteCompiler, verifyCompiledSite } from "../src/sites/index.js";

const ctx = { blobs: noBlobs };
const file = (path: string, text: string) => ({ path, mediaType: "text/plain", bytes: new TextEncoder().encode(text) });

describe("plainSiteCompiler and verifyCompiledSite", () => {
  it("escapes HTML, is deterministic, sorts files, checks digests/paths/duplicates/entry", async () => {
    const spec = { kind: "plain", title: "<script>alert(1)</script>", tagline: "A & B",
      sections: [{ heading: "\"Hi\"", body: "One\n\nTwo <b>" }] };
    const r1 = await verifyCompiledSite(await plainSiteCompiler.compile(spec, ctx));
    const r2 = await verifyCompiledSite(await plainSiteCompiler.compile(structuredClone(spec), ctx));
    const html = new TextDecoder().decode(r1.bytes.get("index.html"));
    expect([r2.digest, html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), html.includes("<script>"),
      html.includes("<p>One</p><p>Two &lt;b&gt;</p>"), r1.files.map((f) => f.path)])
      .toEqual([r1.digest, true, false, true, ["404.html", "index.html"]]);
    await expect(plainSiteCompiler.compile({ kind: "recipe" }, ctx)).rejects.toMatchObject({ code: "ValidationFailed" });

    const rel = await verifyCompiledSite({ entry: "index.html", files: [file("z.txt", "z"), file("index.html", "hi")] });
    expect([rel.files.map((f) => f.path), rel.digest]).toEqual([["index.html", "z.txt"], await siteReleaseDigest(rel.files)]);
    await expect(verifyCompiledSite({ entry: "index.html", files: [{ ...file("index.html", "hi"), sha256: "0".repeat(64) }] }))
      .rejects.toThrow(/wrong SHA-256/);
    await expect(verifyCompiledSite({ entry: "index.html", files: [file("index.html", "hi")], digest: "0".repeat(64) }))
      .rejects.toThrow(/wrong release digest/);
    for (const p of ["../x", "/abs", "a//b", "a/./b", "a b"])
      await expect(verifyCompiledSite({ entry: "index.html", files: [file("index.html", "hi"), file(p, "x")] }), p)
        .rejects.toMatchObject({ code: "ValidationFailed" });
    for (const bad of [{ entry: "index.html", files: [file("index.html", "a"), file("index.html", "b")] },
      { entry: "home.html", files: [file("index.html", "hi")] }])
      await expect(verifyCompiledSite(bad)).rejects.toMatchObject({ code: "ValidationFailed" });
  });
});
