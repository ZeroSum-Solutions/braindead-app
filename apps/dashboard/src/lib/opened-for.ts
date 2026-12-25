/** Who a tab was opened for: a company and a person. */
export interface Member { readonly tenantId: string; readonly userId: string }

/**
 * All tabs share the sign-in cookies, so a sign-in in one tab changes whom the others act for. Every request says whom its
 * tab was opened for, and the proxy refuses it when someone else is signed in by then (`requireLiveSession`). So a tab never
 * reads from or saves into another company, also in the moment before it notices the new sign-in itself (`watchSession`).
 */
export const OPENED_FOR_HEADER = "X-ZS-Opened-For";
export const SIGN_UP_USER_HEADER = "X-ZS-Sign-Up-User";
export const OTHER_SIGN_IN = "other_sign_in";
export const memberKey = (m: Member) => `${m.tenantId}/${m.userId}`;

let openedFor: string | null = null;
let onRefused: (() => void) | null = null;
/** Registers what stops the tab; returns the call that takes it back. */
export const onOtherSignIn = (stop: () => void) => { onRefused = stop; return () => { if (onRefused === stop) onRefused = null; }; };
/** Told of every failed answer, so the tab also stops when the caller handles the error in its own way. */
export const noteReason = (reason: unknown) => { if (reason === OTHER_SIGN_IN) onRefused?.(); };

/** Called in the browser only, before the first page asks for anything. */
export const setOpenedFor = (m: Member) => { openedFor = memberKey(m); };
export const openedForHeader = (): Record<string, string> => (openedFor === null ? {} : { [OPENED_FOR_HEADER]: openedFor });
