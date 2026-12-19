import { createDemoActions } from "./demo/actions";
import { createDemoAdapter, type DemoControls } from "./demo/adapter";
import { createDemoDocumentIntake } from "./demo/document-intake";
import { createDemoMedia, type DemoMediaControls } from "./demo/media";
import { createDemoSites, type DemoSiteControls } from "./demo/sites";
import { createDemoTranscripts } from "./demo/transcripts";
import { createHttpClient } from "./http-client";
import type { ZsApi } from "./types";

export * from "./errors";
export type * from "./types";
export {
  ACTION_PAGE_SIZE, bookingCustomerName, byContactName, CONTACT_IDS_PER_CALL, CONTACT_PAGE_SIZE,
  matchesSearch, normalizePhone, RUN_PAGE_SIZE, THREAD_PAGE_SIZE,
} from "./types";

export const API_PROXY_PATH = "/api";
export interface ApiRuntimeConfig { mode?: string | undefined }
export interface ApiRuntime {
  api: ZsApi;
  mode: "live" | "demo";
  demo: (DemoControls & DemoSiteControls & DemoMediaControls) | null;
}

/** next.config.ts sets NEXT_PUBLIC_API_MODE="live" when ZS_API_URL is set; it carries no URL or token. */
export const readEnvConfig = (): ApiRuntimeConfig => ({ mode: process.env.NEXT_PUBLIC_API_MODE });

export function createApi(config: ApiRuntimeConfig = readEnvConfig()): ApiRuntime {
  if (config.mode !== "live") {
    const opts = { latencyMs: 180 };
    const [demo, sites, media] = [createDemoAdapter(opts), createDemoSites(opts), createDemoMedia(opts)];
    return {
      api: {
        ...demo, ...sites.api, ...media.api,
        ...createDemoTranscripts(opts), ...createDemoActions(opts), ...createDemoDocumentIntake(opts),
      },
      mode: "demo",
      demo: { ...demo, ...sites.controls, ...media.controls },
    };
  }
  return { api: createHttpClient({ baseUrl: API_PROXY_PATH }), mode: "live", demo: null };
}
