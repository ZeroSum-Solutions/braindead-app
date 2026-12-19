import { createWriteStream } from "node:fs";
import { Transform, type Writable } from "node:stream";

const JWT = /eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g;
export const redactJwts = (text: string) => text.replace(JWT, "[redacted JWT]");

/** Log sink that redacts JWTs across chunk boundaries. */
export function redactingLog(file: string): Writable {
  let pending = "";
  const redactor = new Transform({
    transform(chunk: Buffer, _enc, done) {
      pending += chunk.toString("utf8");
      const cut = pending.lastIndexOf("\n") + 1;
      const ready = pending.slice(0, cut);
      pending = pending.slice(cut);
      done(null, redactJwts(ready));
    },
    flush(done) { done(null, redactJwts(pending)); },
  });
  redactor.pipe(createWriteStream(file));
  return redactor;
}
