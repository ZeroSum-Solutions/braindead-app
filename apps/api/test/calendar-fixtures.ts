// Shared pieces for the M5 Google Calendar API tests (google-calendar.md).
import { randomUUID } from "node:crypto";
import {
  createGoogleClient, createLocalStubSessionCheck, generateSealKeyPair, parseSealPrivateKey, parseSealPublicKey, type GoogleClient,
} from "@zs/core";
import type { ScopedDatabase } from "@zs/db";
import { createApp, createHs256Verifier, type GoogleCalendarConfig } from "../src/app.js";
import { ORIGIN, SECRET, type ApiHarness } from "./helpers.js";
import type { FakeGoogle } from "../../../packages/core/test/calendar/fake-google.js";

export { createFakeGoogle, type FakeGoogle } from "../../../packages/core/test/calendar/fake-google.js";
export const STATE_SECRET = ["test", "oauth-state", "s".repeat(32)].join("-");
export const PREVIOUS_STATE_SECRET = ["test", "oauth-state", "p".repeat(32)].join("-");
export const CHANNEL_SECRET = ["test", "channel", "c".repeat(32)].join("-");
export const SEAL_KEYS = generateSealKeyPair();
export const TOKEN_PUBLIC_KEY = parseSealPublicKey(SEAL_KEYS.publicKey);
export const TOKEN_PRIVATE_KEY = parseSealPrivateKey(SEAL_KEYS.privateKey);
export const REDIRECT_URL = "http://127.0.0.1:8787/oauth/google/callback";
export const RETURN_URL = "https://app.haldenrowe.example/settings/calendar?tab=google";
export const fakeClient = (g: FakeGoogle): GoogleClient => createGoogleClient({ config: g.clientConfig({ redirectUrl: REDIRECT_URL }) });
export const googleConfig = (google: GoogleClient, over: Partial<GoogleCalendarConfig> = {}): GoogleCalendarConfig => ({
  google, stateSecrets: { current: STATE_SECRET }, tokenPublicKey: TOKEN_PUBLIC_KEY, returnUrl: RETURN_URL,
  channelSecret: CHANNEL_SECRET, ...over,});
export const calendarApp = (h: ApiHarness, opts: {
  clock: { now(): Date }; googleCalendar?: GoogleCalendarConfig; db?: ScopedDatabase; onError?: (error: unknown) => void;
}) => createApp({
  verifier: createHs256Verifier(SECRET, { clock: opts.clock }), sessionCheck: createLocalStubSessionCheck(h.database.db, opts.clock),
  clock: opts.clock, db: opts.db ?? h.database.db, generateId: randomUUID, config: { allowedOrigins: [ORIGIN] },
  ...(opts.googleCalendar ? { googleCalendar: opts.googleCalendar } : {}), ...(opts.onError ? { onError: opts.onError } : {}),});
