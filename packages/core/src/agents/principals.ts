// The agents' own principals (agents.md G-1, G-14, G-23): no member, no permission.
import { AGENT_KINDS, SEATS, type AgentKind, type Seat } from "@zs/contracts";
import { derivedId } from "../edge/ids.js";

export const agentActorId = (tid: string, kind: AgentKind = "inquiry_followup") =>
  derivedId(tid, kind === "inquiry_followup" ? "followup-agent" : `${kind}-agent`, "actor");
export const seatActorId = (tid: string, seat: Seat) => derivedId(tid, `${seat}-seat`, "actor");
/** Everyone whose sends a tenant stop holds (G-28). */
export const agentPrincipals = (tid: string): readonly string[] =>
  [...AGENT_KINDS.map((k) => agentActorId(tid, k)), ...SEATS.map((s) => seatActorId(tid, s))];
