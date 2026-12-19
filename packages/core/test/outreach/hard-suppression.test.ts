// Hard suppression (Broken English / Rise Movement, their staff and domains).
import { describe, expect, it } from "vitest";
import { consentBlock, filterHardSuppressed, hardSuppressionHit, isHardSuppressed } from "../../src/index.js";

const list = [
  { company: "Iron Peak Fitness", email: "owner@ironpeakfit.com", name: "Sam Lee" },
  { company: "Broken English Jewelry", email: "buyer@brokenenglishjewelry.com", name: "Owner W" },
  { company: "BE Store NY", email: "ny@shop.brokenenglishjewelry.com" },
  { company: "Studio X", website: "https://www.risemovement.studio/about", email: "hello@studiox.com" },
  { company: "Rise Movement", email: "front@gmail.com" },
  { company: "Rise-Movement LLC" },
  { company: "Some Gym", email: "jason.walsh@gmail.com" },
  { company: "Some Gym 2", name: "Jason Walsh", email: "owner@somegym2.com" },
  { company: "Gem & Co", email: "office@brokenenglishjewelry.com", name: "Polina Schultz" },
  { company: "Oak Jewellers", email: "oak@oakjewellers.com" },
  { company: "Rise Fitness Group", email: "hi@risefitnessgroup.com" },
];
const base = { channel: "email" as const, consent: "granted" as const, suppressed: false };

describe("hard suppression", () => {
  it("filters Broken English, Rise Movement and their people from a mixed list", () => {
    const { kept, removed } = filterHardSuppressed(list);
    expect(kept.map((k) => k.company)).toEqual(["Iron Peak Fitness", "Oak Jewellers", "Rise Fitness Group"]);
    expect(removed.map((r) => r.reason).sort()).toEqual(["company", "company", "domain", "domain", "domain", "domain", "person", "person"]);
  });

  it.each<[Record<string, string>, string | null]>([
    [{ email: "A@BrokenEnglishJewelry.com" }, "domain"], [{ email: "a@mail.risemovement.studio" }, "domain"],
    [{ email: "a@rise-movement.com" }, "domain"], [{ website: "HTTPS://WWW.RiseMovement.studio/x?y=1" }, "domain"],
    [{ company: "  broken-english  " }, "company"], [{ company: "Oak Jewellers", email: "oak@oakjewellers.com" }, null],
    [{ website: "https://risemovement.studio/contact?email=hello@example.com", email: "front@gmail.com" }, "domain"],
    [{ email: "jason.walsh+training@gmail.com" }, "person"],
  ])("hardSuppressionHit(%j) -> %j", (entry, expected) => {
    expect(hardSuppressionHit(entry)).toBe(expected);
    expect(isHardSuppressed(entry)).toBe(expected !== null);
  });

  it.each<[string, "marketing" | "transactional", string | undefined, string | null]>([
    ["x@brokenenglishjewelry.com", "marketing", undefined, "suppressed"],
    ["x@fine.com", "marketing", undefined, null],
    ["x@brokenenglishjewelry.com", "transactional", undefined, null],
    ["owner@somegym2.com", "marketing", "Jason Walsh", "suppressed"],
  ])("consentBlock(%s, %s, %s)", (address, purpose, name, expected) => {
    expect(consentBlock({ ...base, purpose, address, ...(name ? { name } : {}) })).toBe(expected);
  });
});
