import { describe, expect, it } from "vitest";
import { parseVoiceNumberArgs } from "../src/voice-number.js";

const T = "11111111-1111-4111-8111-111111111111";
describe("parseVoiceNumberArgs", () => {
  it("reads full change and removal", () => {
    expect(parseVoiceNumberArgs([
      "--tenant", T, "--forward-to", "+15555550199", "--ring-seconds", "25",
      "--booking-url", "https://book.example/x", "--disclosure-version", "v2", "--enable",
    ])).toEqual({
      tenantId: T, forwardTo: "+15555550199", ringSeconds: 25, textbackEnabled: true,
      bookingUrl: "https://book.example/x", disclosureVersion: "v2",
    });
    expect(parseVoiceNumberArgs(["--tenant", T, "--remove"])).toEqual({ tenantId: T, forwardTo: null });
  });

  it.each([
    [["--tenant", T, "--remove", "--forward-to", "+15555550199"]], [["--tenant", "nope", "--forward-to", "+15555550199"]],
    [["--tenant", T]], [["--tenant", T, "--forward-to", "+1", "--enable", "--disable"]],
    [["--tenant", T, "--forward-to", "+1", "--disclosure", "words"]], [["--tenant", T, "--forward-to", "+1", "--ring-seconds", "x"]],
  ])("refuses %j", (argv) => { expect(parseVoiceNumberArgs(argv)).toBeNull(); });
});
