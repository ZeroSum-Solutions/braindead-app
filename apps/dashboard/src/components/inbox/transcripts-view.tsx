"use client";

import { Microphone, VoicemailIcon } from "@phosphor-icons/react";
import { useState } from "react";
import type { TranscriptionSummary } from "@zs/contracts";
import { Badge } from "@/components/ui/badge";
import { Tray, TrayBody, TrayHeader, TrayTitle } from "@/components/ui/card";
import { EmptyState, ErrorNote, LoadingRows, PageHeader } from "@/components/ui/states";
import { BackLink, PickPlaceholder, RowIcon, SplitPane, When } from "@/components/account/shared";
import { plural } from "@/lib/plural";
import { useDisplayZone, useTranscription, useTranscriptions } from "@/lib/queries";
import { formatDay } from "@/lib/time";
import { cn } from "@/lib/utils";

export const TRANSCRIPT_STATUS: Record<
  TranscriptionSummary["status"], { label: string; tone: "neutral" | "info" | "success" | "danger" }
> = {
  queued: { label: "Waiting for the worker", tone: "neutral" },
  running: { label: "Transcribing", tone: "info" },
  completed: { label: "Ready", tone: "success" },
  failed: { label: "Retrying", tone: "info" },
  dead_letter: { label: "Could not transcribe", tone: "danger" },
};
const ERROR_TEXT: Record<string, string> = {
  audio_too_large: "The file is larger than 100 MB.",
  audio_too_long: "The recording is longer than 60 minutes.",
  audio_format: "This file type is not supported. Use wav, mp3, m4a, ogg, webm or flac.",
};

export const speakerName = (label: string | null) => (label === null ? "Unknown speaker" : `Speaker ${label.slice(1)}`);
export function formatClock(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function TranscriptsView() {
  const [selected, setSelected] = useState<string | null>(null);
  const jobs = useTranscriptions();
  const zone = useDisplayZone();
  return (
    <>
      <PageHeader title="Transcripts" description="Voicemails and uploaded recordings, written out with who said what."
        actions={<BackLink href="/inbox" label="Inbox" />} />
      <SplitPane
        list={
          <Tray aria-labelledby="transcripts-list-title">
            <TrayHeader><TrayTitle id="transcripts-list-title">Recordings</TrayTitle></TrayHeader>
            <TrayBody className="px-2 pb-2">
              {jobs.isPending ? <LoadingRows label="Loading recordings" /> : null}
              {jobs.isError ? <ErrorNote error={jobs.error} retry={() => void jobs.refetch()} /> : null}
              {jobs.data?.length === 0 ? (
                <EmptyState title="No recordings yet">Voicemails and uploaded audio show here once they are transcribed.</EmptyState>
              ) : null}
              {jobs.data?.map((job) => {
                const status = TRANSCRIPT_STATUS[job.status];
                return (
                  <button key={job.id} type="button" data-job={job.id} aria-pressed={job.id === selected}
                    onClick={() => setSelected(job.id)}
                    className={cn("flex min-h-14 w-full items-center gap-3 rounded-md bg-surface p-3 text-left shadow-card",
                      job.id === selected && "outline-2 outline-accent")}>
                    <RowIcon icon={job.sourceKind === "voicemail" ? VoicemailIcon : Microphone} />
                    <span className="min-w-0 flex-1">
                      <span className="block font-bold text-fg">{job.sourceKind === "voicemail" ? "Voicemail" : "Uploaded audio"}</span>
                      <span className="block text-sm text-muted"><When at={job.createdAt} zone={zone} /></span>
                    </span>
                    <Badge tone={status.tone}>{status.label}</Badge>
                  </button>
                );
              })}
            </TrayBody>
          </Tray>
        }
        detail={selected ? <JobPane id={selected} zone={zone} />
          : <PickPlaceholder title="Pick a recording" body="Select a recording to read its transcript." />}
      />
    </>
  );
}

function JobPane({ id, zone }: { id: string; zone: string }) {
  const job = useTranscription(id);
  const t = job.data?.transcript;
  return (
    <Tray aria-labelledby="transcript-title" aria-busy={job.isPending}>
      <TrayHeader><TrayTitle id="transcript-title">Transcript</TrayTitle></TrayHeader>
      <div className="px-3 pb-3 lg:px-4 lg:pb-4">
        {job.isPending ? <LoadingRows rows={4} label="Loading transcript" /> : null}
        {job.isError ? <ErrorNote error={job.error} retry={() => void job.refetch()} /> : null}
        {t ? (
          <>
            <p className="mb-3 text-sm text-muted">
              {formatClock(t.durationMs)} long, {plural(t.speakers.length, "speaker", "speakers")}.{" "}
              Kept until {formatDay(t.expiresAt, zone)}.
            </p>
            <ol className="space-y-3" aria-label="Transcript">
              {t.segments.map((seg, i) => (
                <li key={i} data-segment className="rounded-md bg-surface p-3 shadow-card">
                  <p className="mb-1 flex items-center gap-2 text-xs font-bold text-muted">
                    <span data-speaker>{speakerName(seg.speaker)}</span><span aria-hidden>·</span><span>{formatClock(seg.startMs)}</span>
                  </p>
                  <p className="text-fg">{seg.text}</p>
                </li>
              ))}
            </ol>
          </>
        ) : null}
        {job.data && !t ? (
          <EmptyState title={TRANSCRIPT_STATUS[job.data.status].label}>
            {job.data.status === "dead_letter"
              ? ERROR_TEXT[job.data.lastErrorCode ?? ""] ?? "The worker could not read this recording. Upload it again."
              : "The transcript shows here when the worker finishes."}
          </EmptyState>
        ) : null}
      </div>
    </Tray>
  );
}
