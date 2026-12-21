// Entry point: `pnpm image:worker` (image-port.md IM-7, IM-11, IM-13).
import process from "node:process";
import { parseImageRunnerEnv } from "../images/config.js";
import { startImageWorker } from "../images/start.js";
import { runWorkerCli } from "./worker-cli.js";

await runWorkerCli(
  "IMAGE_WORKER", "Image", parseImageRunnerEnv(process.env),
  async (e, d) => { const { worker, close } = await startImageWorker(e, d); return { run: () => worker.runOnce(), close }; },
  (s) => Object.values(s).some((c) => c > 0),
);
