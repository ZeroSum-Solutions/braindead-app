// business.ts loads index.ts which loads company-facts.ts: either may load first.
import { expect, it } from "vitest";
import { WEEKDAYS } from "../src/business.js";

it("loads business.ts before the package index without a TDZ error", () => expect(WEEKDAYS).toHaveLength(7));
