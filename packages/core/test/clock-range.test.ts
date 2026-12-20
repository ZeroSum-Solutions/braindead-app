// Every CRM, intake and source writer checks the injected clock before touching the DB (UTC 0001..9999).
import { describe, expect, it } from "vitest";
import { ValidationFailed, type ActionBinding, type ActionCommand } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { crmHandlers, dealDetailsHandlers, intakeHandlers, sourceHandlers } from "../src/index.js";

const writers = { ...crmHandlers, ...dealDetailsHandlers, ...intakeHandlers, ...sourceHandlers };

describe("clock range in CRM, intake and source writers", () => {
  it.each(Object.keys(writers))("%s refuses clocks outside UTC 0001-9999 before any query", async (actionType) => {
    for (const ts of ["0000-06-01T00:00:00.000Z", "+010000-01-01T00:00:00.000Z"]) {
      const queries: string[] = [];
      const tx = { query: async (sql: string) => { queries.push(sql); return { rows: [], rowCount: 0 }; } } as unknown as Transaction;
      const err = await writers[actionType]!.handle({
        tx, command: {} as ActionCommand, binding: {} as ActionBinding,
        now: new Date(ts), clock: () => new Date(ts), config: {}, generateId: () => "",
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ValidationFailed);
      expect([(err as Error).message, queries]).toEqual([expect.stringMatching(/outside UTC years 0001 through 9999/), []]);
    }
  });
});
