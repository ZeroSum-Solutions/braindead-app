import type { Timer } from "../../src/lib/server/body";
export function chunkedBody(items: Uint8Array[], end: "close" | "stall" | "fail" = "close") {
  const queue = [...items]; const state = { pulls: 0, cancelled: false, served: 0 };
  const stream = new ReadableStream<Uint8Array>({ pull(c) { state.pulls += 1; const chunk = queue.shift();
      if (chunk) { state.served += 1; c.enqueue(chunk); }
      else if (end === "close") c.close();
      else if (end === "fail") c.error(new Error("aborted"));
    }, cancel() { state.cancelled = true; }, }, { highWaterMark: 0 });
  return { stream, state };
}
export const chunks = (count: number, size: number) => Array.from({ length: count }, () => new Uint8Array(size).fill(0x61));
export function manualTimer() { const timer = { started: [] as number[], cleared: 0, fire: () => {} };
  const start: Timer = (ms, fire) => { timer.started.push(ms); timer.fire = fire; return () => { timer.cleared += 1; }; };
  return { timer, start };
}
export const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
