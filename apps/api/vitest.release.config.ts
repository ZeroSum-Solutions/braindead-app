// Runs only the release checks (docs/requirements/release-checks.md), with one guard taken out when RELEASE_REMOVE_GUARD names it.
import { mergeConfig } from "vitest/config";
import { removeGuardPlugin, removedGuard } from "./test/release/cases.js";
import base from "./vitest.config.js";

const guard = removedGuard();
const config = mergeConfig(base, { plugins: guard ? [removeGuardPlugin(guard)] : [] });
config.test!.include = ["test/release/agent-path.test.ts"];
// The cache on disk does not know which guard is out: a later run would get the source of an earlier one.
config.test!.fsModuleCache = false;
export default config;
