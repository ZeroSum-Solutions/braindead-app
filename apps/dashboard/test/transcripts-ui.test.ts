// Transcripts screen (transcription.md X-7).
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import { transcriptionDetailSchema, transcriptionListSchema } from "@zs/contracts";
import { formatClock, speakerName, TranscriptsView } from "../src/components/inbox/transcripts-view";
import { isApiError } from "../src/lib/api";
import { createDemoTranscripts, DEMO_DEAD_JOB_ID, DEMO_TRANSCRIPT_JOB_ID } from "../src/lib/api/demo/transcripts";
import { keys, renderScreen } from "./helpers/render";

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: () => undefined, replace: () => undefined }), usePathname: () => "/inbox/transcripts", }));
const api = createDemoTranscripts({ clock: { now: () => new Date("2026-10-20T15:00:00.000Z") } });

describe("transcripts", () => {
  it("lists newest first, returns ordered segments, 404s unknown jobs, renders statuses, and formats labels", async () => {
    const list = await api.listTranscriptions();
    expect(transcriptionListSchema.safeParse({ items: list }).success).toBe(true);
    expect(list.map((j) => j.createdAt)).toEqual([...list.map((j) => j.createdAt)].sort().reverse());
    expect(list.find((j) => j.id === DEMO_TRANSCRIPT_JOB_ID)?.transcript).toMatchObject({ speakerCount: 2, segmentCount: 3 });
    const detail = await api.getTranscription(DEMO_TRANSCRIPT_JOB_ID);
    expect(transcriptionDetailSchema.safeParse(detail).success).toBe(true);
    const starts = detail.transcript!.segments.map((s) => s.startMs);
    expect([detail.transcript?.segments.map((s) => s.speaker), starts]).toEqual([["S1", "S2", "S1"], [...starts].sort((a, b) => a - b)]);
    await expect(api.getTranscription("00000000-0000-4000-8000-000000000000")).rejects.toSatisfy((e) => isApiError(e, "not_found"));
    const html = renderScreen(h(TranscriptsView), { fill: (c) => void c.setQueryData(keys.transcriptions, list) })
      .replaceAll("<!-- -->", "");
    for (const s of [ "Voicemail", "Ready", "Waiting for the worker", "Could not transcribe",
      `data-job="${DEMO_DEAD_JOB_ID}"`, "Pick a recording", ]) expect(html).toContain(s);
    expect([speakerName("S2"), speakerName(null), formatClock(65_400)]).toEqual(["Speaker 2", "Unknown speaker", "1:05"]);
  });
});
