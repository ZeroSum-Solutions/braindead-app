// BT-7: claim one browser job, run it through hooks with final secret redaction (BT-8), and finish.
import type { BrowserClaim, BrowserFinishInput, BrowserRun } from "@zs/contracts";
import type { BrowserRunner } from "./port.js";
import { profilePath } from "./profile.js";
import { createSecretRedactor } from "./redact.js";
import type { BrowserRunnerService } from "./service.js";

export interface BrowserJobDeps {
  readonly service: BrowserRunnerService;
  readonly runner: BrowserRunner;
  readonly browserRoot: string;
  readonly signal?: AbortSignal;
}

export async function runBrowserJob(deps: BrowserJobDeps): Promise<{ claim: BrowserClaim; run: BrowserRun } | null> {
  const claim = await deps.service.claim();
  if (!claim) return null;
  const lease = { runId: claim.runId, token: claim.leaseToken };
  const redact = createSecretRedactor(claim.credentials);
  let finish: BrowserFinishInput;
  try {
    const out = await deps.runner.plan({
      claim,
      profileDir: profilePath(deps.browserRoot, claim.tenantId, claim.targetId),
      hooks: {
        beforeStep: async () => (await deps.service.control(lease)).stop,
        recordStep: (input) => deps.service.appendEvent(lease, input.url === undefined ? input : { ...input, url: redact.url(input.url) }),
        saveArtifact: (input) => deps.service.putArtifact(lease, { ...input, name: redact.text(input.name) }),
      },
    }, deps.signal);
    finish = out.outcome === "read_done" ? { outcome: "read_done" }
      : { outcome: "stopped", reason: out.outcome === "stopped" ? out.reason : "runner_error" };
  } catch {
    finish = { outcome: "stopped", reason: "runner_error" };
  }
  return { claim, run: await deps.service.finish(lease, finish) };
}
