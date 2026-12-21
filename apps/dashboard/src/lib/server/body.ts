/** Reads a request body without buffering past `maxBytes` or waiting past `deadlineMs`. */
export type BodyRead = { ok: true; bytes: Uint8Array<ArrayBuffer> } | { ok: false; reason: "too_large" | "timeout" | "failed" };
export type Timer = (ms: number, fire: () => void) => () => void;
export const realTimer: Timer = (ms, fire) => { const id = setTimeout(fire, ms); return () => clearTimeout(id); };
export interface BodyTiming { deadlineMs?: number; timer?: Timer }
export interface BodyLimits extends BodyTiming { maxBytes: number; deadlineMs: number; signal?: AbortSignal }

export async function readBoundedBody(req: Request, limits: BodyLimits): Promise<BodyRead> {
  const declared = req.headers.get("content-length");
  if (declared !== null) {
    if (!/^\d+$/.test(declared.trim())) return { ok: false, reason: "failed" };
    if (Number(declared) > limits.maxBytes) return { ok: false, reason: "too_large" };
  }
  if (!req.body) return { ok: true, bytes: new Uint8Array(0) };
  const reader = req.body.getReader();
  let stop: (reason: "timeout" | "failed") => void = () => {};
  const stopped = new Promise<{ stop: "timeout" | "failed" }>((resolve) => { stop = (r) => resolve({ stop: r }); });
  const signal = limits.signal ?? req.signal;
  const onAbort = () => stop("failed");
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  const clearTimer = (limits.timer ?? realTimer)(limits.deadlineMs, () => stop("timeout"));
  const refuse = (reason: "timeout" | "failed" | "too_large"): BodyRead => {
    reader.cancel().catch(() => {}); return { ok: false, reason };
  };
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), stopped]);
      if ("stop" in next) return refuse(next.stop);
      if (next.done) break;
      total += next.value.byteLength;
      if (total > limits.maxBytes) return refuse("too_large");
      chunks.push(next.value);
    }
  } catch { return refuse("failed"); }
  finally { clearTimer(); signal.removeEventListener("abort", onAbort); }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { bytes.set(c, offset); offset += c.byteLength; }
  return { ok: true, bytes };
}
