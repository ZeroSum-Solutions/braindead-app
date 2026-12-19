import { useState } from "react";
import { isApiError } from "./api/errors";
import { newId as defaultNewId } from "./id";

export interface IntentKeys {
  keyFor(payload: unknown): string;
  settle(payload: unknown, error?: unknown): void;
}

export const fingerprint = (value: unknown) => JSON.stringify(value, (_key, item: unknown) =>
  item !== null && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : item);

/** True for success or 4xx; network/5xx/invalid_response keep the key for safe replay. */
export function isDefinitive(error: unknown): boolean {
  if (error === undefined || error === null) return true;
  if (!isApiError(error) || error.kind === "network" || error.kind === "invalid_response") return false;
  return error.status !== null && error.status >= 400 && error.status < 500;
}

export function createIntentKeys(newId: () => string = defaultNewId): IntentKeys {
  const pending = new Map<string, string>();
  return {
    keyFor(payload) {
      const print = fingerprint(payload);
      const key = pending.get(print) ?? newId();
      pending.set(print, key);
      return key;
    },
    settle(payload, error) { if (isDefinitive(error)) pending.delete(fingerprint(payload)); },
  };
}

export const useIntentKey = () => useState(() => createIntentKeys())[0];
