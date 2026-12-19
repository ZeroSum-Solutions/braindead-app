// agents.md G-1: dashboard agentActorId matches core and demo seed.
import { describe, expect, it } from "vitest";
import { agentActorId as coreAgentActorId } from "@zs/core";
import { agentActorId } from "../src/lib/agent-actor";
import { DEMO_AGENT_ACTOR_ID, DEMO_TENANT_ID } from "../src/lib/api/demo/seed";

describe("agent actor ID", () => {
  it.each([DEMO_TENANT_ID, "00000000-0000-4000-8000-000000000001", "f47ac10b-58cc-4372-a567-0e02b2c3d479"])(
    "matches core for %s", async (tenant) => expect(await agentActorId(tenant)).toBe(coreAgentActorId(tenant)),
  );
  it("matches DEMO_AGENT_ACTOR_ID and returns null without Web Crypto", async () => {
    expect([await agentActorId(DEMO_TENANT_ID), await agentActorId(DEMO_TENANT_ID, null)]).toEqual([DEMO_AGENT_ACTOR_ID, null]);
  });
});
