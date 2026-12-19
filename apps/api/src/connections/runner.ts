// Bounded connections cron runner (connections.md C-9).
import type { ConnectionsWorker } from "@zs/core";

export const createConnectionsRunner = (worker: Pick<ConnectionsWorker, "pass">): { run(): Promise<object> } =>
  ({ run: () => worker.pass() });
