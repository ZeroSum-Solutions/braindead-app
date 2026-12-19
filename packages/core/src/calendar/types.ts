// Google Calendar seam (google-calendar.md): implemented over injected fetch by google.ts.
export interface RequestOptions { readonly signal?: AbortSignal }
export class GoogleRequestFailed extends Error {
  constructor(readonly code: string, readonly retry: boolean, readonly status: number | null = null) {
    super(`Google request failed: ${code}`);
    this.name = "GoogleRequestFailed";
  }
}
export interface GoogleTokenGrant {
  readonly accessToken: string; readonly expiresInSeconds: number;
  readonly refreshToken: string | null; readonly scope: string; readonly email: string | null;
}
export interface GoogleEventTime { readonly dateTime?: string; readonly date?: string; readonly timeZone?: string }
export interface GoogleEvent {
  readonly id: string; readonly status?: string; readonly transparency?: string; readonly eventType?: string;
  readonly start?: GoogleEventTime; readonly end?: GoogleEventTime;
  readonly attendees?: ReadonlyArray<{ readonly self?: boolean; readonly responseStatus?: string }>;
  readonly extendedProperties?: { readonly private?: Readonly<Record<string, string>> };
}
export interface GoogleEventPage {
  readonly items: readonly GoogleEvent[]; readonly nextPageToken: string | null; readonly nextSyncToken: string | null;
}
export type ListEventsQuery =
  | { readonly calendarId: string; readonly syncToken: string; readonly pageToken?: string }
  | { readonly calendarId: string; readonly timeMin: string; readonly timeMax: string; readonly pageToken?: string };
export interface NewGoogleEvent {
  readonly id: string; readonly summary: string; readonly start: string; readonly end: string;
  readonly privateProperties: Readonly<Record<string, string>>;
}
export interface GoogleClient {
  authorizeUrl(input: {
    readonly state: string; readonly codeChallenge: string; readonly loginHint?: string; readonly hostedDomain?: string;
  }): string;
  exchangeCode(input: { readonly code: string; readonly codeVerifier: string }, options?: RequestOptions): Promise<GoogleTokenGrant>;
  refreshAccessToken(
    refreshToken: string, options?: RequestOptions,
  ): Promise<{ accessToken: string; expiresInSeconds: number }>;
  revoke(token: string, options?: RequestOptions): Promise<void>;
  listEvents(accessToken: string, query: ListEventsQuery, options?: RequestOptions): Promise<GoogleEventPage>;
  insertEvent(
    accessToken: string, calendarId: string, event: NewGoogleEvent, options?: RequestOptions,
  ): Promise<"created" | "exists">;
  watch(accessToken: string, input: {
    readonly calendarId: string; readonly channelId: string; readonly address: string; readonly token: string;
  }, options?: RequestOptions): Promise<{ resourceId: string; expiresAt: number }>;
  stopChannel(
    accessToken: string, input: { readonly channelId: string; readonly resourceId: string }, options?: RequestOptions,
  ): Promise<void>;
}
