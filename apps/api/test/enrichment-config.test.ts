// enrichment.md E-5, E-9: worker env parsing and gates.
import { describe, expect, it } from "vitest";
import { parseEnrichmentEnv } from "@zs/core";
import { parseEnrichmentRunnerEnv } from "../src/enrichment/config.js";

const base = { ENRICHMENT_WORKER: "on", ENRICHMENT_DATABASE_URL: "postgres://svc@127.0.0.1:5432/zs" };
describe("enrichment env and gates", () => {
  it("validates runner env and treats non-exact gate values as off", () => {
    expect([parseEnrichmentRunnerEnv({}), parseEnrichmentRunnerEnv({ ENRICHMENT_WORKER: "ON", ENRICHMENT_DATABASE_URL: "x" }),
      parseEnrichmentRunnerEnv({ ...base, ENRICHMENT_PROVIDER: "fake" })?.tregToken]).toEqual([null, null, undefined]);
    expect(() => parseEnrichmentRunnerEnv({ ENRICHMENT_WORKER: "on" })).toThrow(/ENRICHMENT_DATABASE_URL/);
    expect(() => parseEnrichmentRunnerEnv({ ...base, ENRICHMENT_DATABASE_URL: "postgres://svc@db.example.com:5432/zs" }))
      .toThrow(/DATABASE_CA_CERT/);
    expect(() => parseEnrichmentRunnerEnv({ ...base, ENRICHMENT_PROVIDER: "treg" })).toThrow(/TREG_TOKEN/);
    expect(parseEnrichmentRunnerEnv({ ...base, ENRICHMENT_PROVIDER: "treg", TREG_TOKEN: "treg-test-token",
      TREG_ARCHIVE_CONFIRMED_OFF: "true" })).toMatchObject({ claimLimit: 5, providerTimeoutMs: 15_000, tregToken: "treg-test-token",
      enrichment: { provider: "treg", archiveConfirmedOff: true } });
    expect([
      parseEnrichmentEnv({ ENRICHMENT_PROVIDER: "treg", TREG_ARCHIVE_CONFIRMED_OFF: "TRUE" }).archiveConfirmedOff,
      parseEnrichmentEnv({ ENRICHMENT_PROVIDER: "other" }).provider,
      parseEnrichmentEnv({ ENRICHMENT_DISABLED: "1" }).disabled,
      parseEnrichmentEnv({ ENRICHMENT_PRICE_COMPANY_CENTS: "0" }).prices["company.enrich"],
    ]).toEqual([false, undefined, true, 5]);
  });
});
