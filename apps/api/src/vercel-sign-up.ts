import process from "node:process";
import { getRequestListener } from "@hono/node-server";
import { parseSignUpWorkerEnv } from "./sign-up/config.js";
import { signUpInternalRoutes } from "./sign-up/internal.js";
import { startSignUpWorker } from "./sign-up/start.js";

const clock = { now: () => new Date() };
const env = parseSignUpWorkerEnv(process.env);
export default getRequestListener(signUpInternalRoutes({
  worker: env === null ? null : startSignUpWorker(env, { clock }).worker,
  env: "preview", secrets: env?.internalSecrets ?? { current: "" }, clock,
  onRefused: (operation, reason) => console.warn("Sign-up request refused", { operation, reason }),
  onError: (e) => console.error("Sign-up request failed", e),
}).fetch);
