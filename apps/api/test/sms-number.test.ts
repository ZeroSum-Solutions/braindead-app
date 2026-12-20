import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseSmsNumberArgs } from "../src/sms-number.js";

const t = randomUUID();
describe("pnpm sms:number arguments (T-7)", () => {
  it("parses valid assignment/removal args and refuses invalid ones", () => {
    for (const lead of [[], ["--"]]) {
      expect(parseSmsNumberArgs([...lead, "--tenant", t, "--number", "+15555550100"]))
        .toEqual({ tenantId: t, phoneNumber: "+15555550100" });
      expect(parseSmsNumberArgs([...lead, "--tenant", t, "--number", "+15555550100", "--help-reply", "Halden & Rowe: call 555-0100"]))
        .toEqual({ tenantId: t, phoneNumber: "+15555550100", helpReply: "Halden & Rowe: call 555-0100" });
      expect(parseSmsNumberArgs([...lead, "--tenant", t, "--remove"])).toEqual({ tenantId: t, phoneNumber: null });
    }
    for (const argv of [[], ["--tenant", "not-a-uuid", "--number", "+15555550100"], ["--number", "+15555550100"], ["--tenant", t],
      ["--tenant", t, "--number", "+15555550100", "--remove"], ["--tenant", t, "--remove", "--help-reply", "Hi"],
      ["--tenant", t, "--number", "+15555550100", "extra"], ["--tenant", t, "--numbr", "+15555550100"],
      ["--tenant", t, "--", "--number", "+15555550100"]]) expect(parseSmsNumberArgs(argv)).toBeNull();
  });
});
