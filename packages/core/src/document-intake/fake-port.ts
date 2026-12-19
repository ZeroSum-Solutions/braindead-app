// DL-9: deterministic TypeScript stand-in for the Docling extraction service.
import type { DoclingResult } from "@zs/contracts";
import { DoclingLimitError, type DoclingInput, type DoclingPort } from "./port.js";

export type FakeDoclingMode = "ok" | "too_many_pages" | "timeout" | "crash" | "hang";

export const FAKE_PRICE_LIST: DoclingResult = Object.freeze({
  pageCount: 2, parserVersion: "fake-docling-1",
  tables: [{
    headers: ["Item No", "Product", "Description", "Price", "Color"],
    rows: [
      {
        cells: ["HR-1001", "Linen shirt", "Relaxed fit", "$45.00", "Sand"],
        pageNo: 1, bbox: [0.09, 0.2, 0.9, 0.23],
        snippet: "HR-1001 | Linen shirt | Relaxed fit | $45.00 | Sand",
      },
      {
        cells: ["HR-2002", "Wool scarf", "Hand finished", "$38.50", "Grey"],
        pageNo: 1, bbox: [0.09, 0.23, 0.9, 0.26],
        snippet: "HR-2002 | Wool scarf | Hand finished | $38.50 | Grey",
      },
      {
        cells: ["", "Gift card", "Any amount", "$25.00", ""],
        pageNo: 2, bbox: [0.09, 0.2, 0.9, 0.23],
        snippet: " | Gift card | Any amount | $25.00 | ",
      },
    ],
  }],
}) as unknown as DoclingResult;

export interface FakeDoclingPort extends DoclingPort {
  readonly calls: DoclingInput[];
  returnFor(fileSha256: string, result: DoclingResult): void;
  mode: FakeDoclingMode;
}

export function createFakeDoclingPort(options: { readonly result?: DoclingResult; readonly mode?: FakeDoclingMode } = {}): FakeDoclingPort {
  const byFile = new Map<string, DoclingResult>(), calls: DoclingInput[] = [];
  const port: FakeDoclingPort = {
    calls, mode: options.mode ?? "ok",
    returnFor: (sha, result) => { byFile.set(sha, result); },
    async extract(input) {
      calls.push(input);
      if (port.mode === "too_many_pages" || port.mode === "timeout") throw new DoclingLimitError(port.mode);
      if (port.mode === "crash") throw new Error("the parser crashed");
      if (port.mode === "hang") await new Promise<never>(() => undefined);
      return byFile.get(input.fileSha256) ?? options.result ?? FAKE_PRICE_LIST;
    },
  };
  return port;
}
