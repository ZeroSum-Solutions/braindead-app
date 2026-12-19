import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import {
  Conflict, createDealCommandSchema, createDealOutputSchema, createOrFindContactCommandSchema,
  createOrFindContactOutputSchema, moveDealStageCommandSchema, moveDealStageOutputSchema, type ActionCommand,
} from "@zs/contracts";
import { createDeal, createOrFindContact, moveDealStage } from "../../src/index.js";

const load = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../fixtures/public/crm/${name}.json`, import.meta.url), "utf8"));

it.each<[string, any, any, (cmd: any, ctx: any) => Promise<any>, string?]>([
  ["contact-created", createOrFindContactCommandSchema, createOrFindContactOutputSchema, createOrFindContact, "email"],
  ["contact-import-preserves-consent", createOrFindContactCommandSchema, createOrFindContactOutputSchema, createOrFindContact, "import"],
  ["contact-split-identity", createOrFindContactCommandSchema, null, createOrFindContact, "conflict"],
  ["deal-created", createDealCommandSchema, createDealOutputSchema, createDeal],
  ["deal-stage-moved", moveDealStageCommandSchema, moveDealStageOutputSchema, moveDealStage, "moved"],
  ["deal-stage-stale", moveDealStageCommandSchema, null, moveDealStage, "conflict"],
])("fixture %s", async (name, cmdSchema, outSchema, call, mode) => {
  const ex = load(name);
  const cmd = cmdSchema.parse(ex.command);
  if (mode === "email") expect(cmd.payload.email).toBe("person@example.test");
  if (mode === "conflict") {
    const dispatch = vi.fn(async (_c: ActionCommand): Promise<never> => { throw new Conflict("Conflict", ex.expected.error.details); });
    const err = await call(cmd, { dispatch }).catch((e: unknown) => { if (!(e instanceof Conflict)) throw e; return e; });
    expect(err).toBeInstanceOf(Conflict);
    expect(err).toMatchObject(ex.expected.error);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(cmd);
    return;
  }
  const expected = outSchema.parse(ex.expected);
  const dispatch = vi.fn(async (_c: ActionCommand) => expected);
  const actual = await call(cmd, { dispatch });
  expect(actual).toEqual(expected);
  if (mode === "import") {
    expect(actual.result.contact.consent).toEqual(ex.state.contacts[0].consent);
    expect(actual.result.contact.id).not.toBe(cmd.payload.contactId);
  }
  if (mode === "moved") expect(actual.result.revision).toBe(cmd.payload.expectedRevision + 1);
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(cmd);
});
