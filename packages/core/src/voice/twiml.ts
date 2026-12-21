// TwiML builders (T-10..T-13); every text and attribute is escaped.
const ESCAPES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
// eslint-disable-next-line no-control-regex
const FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

export const escapeXml = (s: string): string => s.replace(FORBIDDEN, "").replace(/[&<>"']/g, (c) => ESCAPES[c]!);
const attrs = (v: Readonly<Record<string, string | number>>) =>
  Object.entries(v).map(([k, val]) => ` ${k}="${escapeXml(String(val))}"`).join("");

export const say = (text: string) => `<Say>${escapeXml(text)}</Say>`;
export const hangup = () => "<Hangup/>";
export const dial = (num: string, o: { readonly timeout: number; readonly action?: string }) =>
  `<Dial${attrs({ timeout: o.timeout, ...(o.action === undefined ? {} : { action: o.action }) })}>${escapeXml(num)}</Dial>`;
export const gather = (inner: string, o: { readonly action: string; readonly timeout: number }) =>
  `<Gather${attrs({ input: "dtmf", numDigits: 1, timeout: o.timeout, action: o.action })}>${inner}</Gather>`;
export const record = (o: {
  readonly action: string; readonly statusCallback: string; readonly maxLength: number; readonly timeout: number;
}) => `<Record${attrs({
  maxLength: o.maxLength, timeout: o.timeout, playBeep: "true", action: o.action, recordingStatusCallback: o.statusCallback,
})}/>`;
export const voiceResponse = (...verbs: readonly string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?><Response>${verbs.join("")}</Response>`;
