"use client";

import { Check, MagicWand, UploadSimple, X } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import {
  imageVariantSchema, IMAGE_PRESETS, MEDIA_CONTENT_TYPES, MEDIA_LIMITS,
  type ImagePreset, type ImageVariant, type MediaAsset,
} from "@zs/contracts";
import { useEffect, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Card, Tray, TrayBody, TrayHeader, TrayTitle } from "@/components/ui/card";
import { DisabledReason } from "@/components/ui/disabled-reason";
import { Label, Select, Textarea } from "@/components/ui/input";
import { ErrorNote, LoadingRows, Skeleton } from "@/components/ui/states";
import { isDefinitive } from "@/lib/intent-key";
import { useImageUrl, useImageVariants, useMediaAssets } from "@/lib/queries";
import { cn, relativeTime } from "@/lib/utils";
import {
  ACCEPTED_TYPES, BACKGROUND_MAX, generateRequest, pickedPhoto, PRESET_HINTS, PRESET_LABELS,
  provenanceRows, uploadedPhotos, variantActions, variantStatus, variantsOf, variantTitle,
} from "./images-model";
import { AccessOrError, ActionButton, useSiteEnv } from "./shared";
import { singleFlight } from "./site-status";

const IMAGES = { topic: "images" };
const CLEAR_BG = "bg-[repeating-conic-gradient(var(--border)_0%_25%,var(--surface)_0%_50%)] bg-[length:16px_16px]";
type Size = { width: number; height: number };

const prependNew = <T extends { id: string }>(list: T[] | undefined, next: T) =>
  list && !list.some((item) => item.id === next.id) ? [next, ...list] : list;

function useMediaWrite<Arg, Out extends { id: string }>(
  keyOf: (arg: Arg) => unknown, send: (arg: Arg, key: string) => Promise<Out>,
  listKey: readonly unknown[], msg: [string, "success" | "info"], onDone?: (out: Out) => void,
) {
  const { qc, toast, intents } = useSiteEnv();
  return useMutation({
    mutationFn: (arg: Arg) => send(arg, intents.keyFor(keyOf(arg))),
    onSettled: (_o, err, arg) => { intents.settle(keyOf(arg), err); void qc.invalidateQueries({ queryKey: listKey }); },
    onSuccess: (out) => {
      qc.setQueryData<Out[]>(listKey, (list) => prependNew(list, out));
      onDone?.(out);
      toast(msg[0], msg[1], IMAGES);
    },
  });
}

function ImageFrame({ image, alt, size, className }: {
  image: ReturnType<typeof useImageUrl>; alt: string; size: Size; className?: string;
}) {
  const ratio = { aspectRatio: `${size.width} / ${size.height}` };
  if (image.isError) {
    return (
      <div style={ratio}
        className={cn("flex items-center justify-center rounded-sm bg-inset p-2 text-center text-xs text-muted", className)}>
        Could not load this image.
      </div>
    );
  }
  if (!image.url) return <div style={ratio} className={cn("w-full", className)}><Skeleton className="h-full w-full rounded-sm" /></div>;
  // eslint-disable-next-line @next/next/no-img-element -- blob URL from authenticated fetch; next/image cannot serve it.
  return <img src={image.url} alt={alt} style={ratio} className={cn("w-full rounded-sm object-contain", CLEAR_BG, className)} />;
}

const ImageView = ({ kind, id, ...rest }: { kind: "asset" | "variant"; id: string; alt: string; size: Size; className?: string }) =>
  <ImageFrame image={useImageUrl(kind, id)} {...rest} />;

const fileIntent = (f: File) => ({ name: f.name, size: f.size, type: f.type, lastModified: f.lastModified });
const localFileProblem = (f: File) =>
  !MEDIA_CONTENT_TYPES.some((t) => t === f.type) ? "Upload a PNG, JPEG or WebP photo."
    : f.size > MEDIA_LIMITS.fileBytes ? "That photo is too large. Upload one under 10 MB."
      : f.size === 0 ? "That file is empty." : null;

function UploadButton({ onUploaded }: { onUploaded: (asset: MediaAsset) => void }) {
  const { api, keys } = useSiteEnv();
  const input = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const upload = useMediaWrite<File, MediaAsset>(
    fileIntent, (f, k) => api.uploadMediaAsset(f, { idempotencyKey: k }), keys.mediaAssets,
    ["Photo uploaded. Pick an edit for it below.", "success"], onUploaded,
  );
  return (
    <div className="space-y-2">
      <input ref={input} type="file" accept={ACCEPTED_TYPES} hidden aria-label="Photo to upload" data-testid="image-upload-input"
        onChange={(e) => {
          const file = e.target.files?.[0]; e.target.value = "";
          if (!file) return;
          const why = localFileProblem(file); setProblem(why);
          if (!why) upload.mutate(file);
        }} />
      <ActionButton variant="secondary" busy={upload.isPending} label="Upload a photo" busyLabel="Uploading"
        icon={<UploadSimple aria-hidden />} onClick={() => input.current?.click()} />
      {problem ? <ErrorNote error={null} message={problem} /> : upload.isError ? <ErrorNote error={upload.error} /> : null}
    </div>
  );
}

function PhotoPicker({ photos, picked, onPick }: { photos: MediaAsset[]; picked: string | null; onPick: (id: string) => void }) {
  return (
    <div role="group" aria-label="Your photos" className="flex flex-wrap gap-2">
      {photos.map((photo, i) => {
        const ring = photo.id === picked ? "bg-accent-tint shadow-[inset_0_0_0_2px_var(--accent)]"
          : "bg-surface shadow-[inset_0_0_0_1px_var(--border-strong)] hover:bg-inset";
        return (
          <button key={photo.id} type="button" aria-pressed={photo.id === picked} onClick={() => onPick(photo.id)}
            data-testid="image-photo" className={cn("press w-20 rounded-md p-1 transition-quick", ring)}>
            <ImageView kind="asset" id={photo.id} alt="" size={photo} />
            <span className="sr-only">Photo {photos.length - i}, uploaded {relativeTime(photo.createdAt).toLowerCase()}</span>
          </button>
        );
      })}
    </div>
  );
}

function GenerateForm({ photo }: { photo: MediaAsset | null }) {
  const { api, keys } = useSiteEnv();
  const [preset, setPreset] = useState<ImagePreset>("background_remove");
  const [background, setBackground] = useState("");
  const checked = generateRequest(photo?.id ?? null, preset, background);
  const generate = useMediaWrite<{ sourceAssetId: string; preset: ImagePreset; params: Record<string, string> }, ImageVariant>(
    (r) => r, (r, k) => api.generateImageVariant(r, { idempotencyKey: k }), keys.imageVariants,
    ["Making your image. It shows below when it is ready to review.", "info"],
  );
  const over = background.trim().length > BACKGROUND_MAX;
  const why = checked.ok ? null : checked.why;
  return (
    <form className="space-y-3" aria-label="Make an edited image"
      onSubmit={(e) => { e.preventDefault(); if (checked.ok && !generate.isPending) generate.mutate(checked.request); }}>
      <div>
        <Label htmlFor="image-preset">Edit</Label>
        <Select id="image-preset" className="w-full sm:w-auto" value={preset} aria-describedby="image-preset-hint"
          onChange={(e) => setPreset(e.target.value as ImagePreset)}>
          {IMAGE_PRESETS.map((v) => <option key={v} value={v}>{PRESET_LABELS[v]}</option>)}
        </Select>
        <p id="image-preset-hint" className="mt-1.5 text-xs text-muted">{PRESET_HINTS[preset]}</p>
      </div>
      {preset === "studio_background_swap" ? (
        <div>
          <Label htmlFor="image-background">Describe the background</Label>
          <Textarea id="image-background" value={background} placeholder="White marble with soft morning light"
            aria-invalid={over || undefined} aria-describedby="image-background-count" onChange={(e) => setBackground(e.target.value)} />
          <p id="image-background-count" className={cn("mt-1 text-xs", over ? "text-danger" : "text-muted")}>
            {background.trim().length} of {BACKGROUND_MAX} characters
          </p>
        </div>
      ) : null}
      {why ? <DisabledReason id="image-generate-why">{why}</DisabledReason> : null}
      <ActionButton type="submit" busy={generate.isPending} disabled={!checked.ok || generate.isPending}
        label="Make image" busyLabel="Starting" icon={<MagicWand aria-hidden />}
        aria-describedby={why ? "image-generate-why" : undefined} />
      {generate.isError ? <ErrorNote error={generate.error} /> : null}
    </form>
  );
}

function VariantCard({ variant, source }: { variant: ImageVariant; source: MediaAsset }) {
  const { api, qc, keys, toast, clearToasts, intents } = useSiteEnv();
  const [flight] = useState(singleFlight);
  const status = variantStatus(variant);
  const actions = variantActions(variant);
  const title = variantTitle(variant);
  const decision = { variantId: variant.id, sha256: variant.sha256 ?? "" };
  const headingRef = useRef<HTMLHeadingElement>(null);
  const isWorking = variant.status === "queued" || variant.status === "running";
  const wasWorking = useRef(isWorking);
  useEffect(() => { if (wasWorking.current && !isWorking) clearToasts(IMAGES.topic); wasWorking.current = isWorking; },
    [isWorking, clearToasts]);
  const refresh = (err: unknown) => { if (isDefinitive(err)) void qc.invalidateQueries({ queryKey: keys.imageVariants }); };
  const finish = (next: ImageVariant | null, msg: string, tone: "success" | "info") => {
    if (next) qc.setQueryData<ImageVariant[]>(keys.imageVariants, (l) => l?.map((i) => (i.id === next.id ? next : i)));
    toast(msg, tone, IMAGES);
    requestAnimationFrame(() => headingRef.current?.focus());
  };
  // Keep both keys until the two-route approval settles so retries replay the same approval.
  const approvalOf = useRef<string | null>(null);
  const approve = useMutation({
    mutationFn: async () => {
      const approval = await api.requestVariantApproval(decision, { idempotencyKey: intents.keyFor(["approval", decision]) });
      approvalOf.current = approval.id;
      return api.approveApproval(approval.id, { idempotencyKey: intents.keyFor(["approve", approval.id]) });
    },
    onSettled: (_a, err) => {
      intents.settle(["approval", decision], err);
      if (approvalOf.current) intents.settle(["approve", approvalOf.current], err);
      if (isDefinitive(err)) approvalOf.current = null;
      refresh(err);
    },
    onSuccess: (answer) => {
      const parsed = imageVariantSchema.safeParse(answer.execution.result);
      finish(parsed.success ? parsed.data : null, "Approved. It is being added to your images.", "success");
    },
  });
  const reject = useMutation({
    mutationFn: () => api.rejectImageVariant(decision, { idempotencyKey: intents.keyFor(["reject", decision]) }),
    onSettled: (_v, err) => { intents.settle(["reject", decision], err); refresh(err); },
    onSuccess: (next) => finish(next, "Rejected. This image will not be used.", "info"),
  });
  const deciding = approve.isPending || reject.isPending;
  const original = useImageUrl("asset", actions.showResult ? source.id : null);
  const edited = useImageUrl("variant", actions.showResult ? variant.id : null);
  const seen = Boolean(original.url && edited.url);
  const waitId = `image-approve-wait-${variant.id}`;
  const run = (which: typeof approve | typeof reject) => flight.run((done) => {
    clearToasts(IMAGES.topic); approve.reset(); reject.reset(); which.mutate(undefined, { onSettled: done });
  });
  const error = approve.isError ? approve.error : reject.isError ? reject.error : null;
  const titleId = `image-variant-${variant.id}`;
  const rows = actions.showProvenance ? provenanceRows(variant) : provenanceRows(variant).slice(0, 1);

  return (
    <Card className="space-y-3" aria-labelledby={titleId} data-status={variant.status}>
      <div className="space-y-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <h3 id={titleId} ref={headingRef} tabIndex={-1} className="focus-inset min-w-0 flex-1 rounded-sm font-medium break-words">
            {title}
          </h3>
          <Badge tone={status.tone} live={status.working} data-testid="image-variant-status">{status.label}</Badge>
        </div>
        <p className="text-xs text-meta">Started {relativeTime(variant.createdAt).toLowerCase()}</p>
      </div>
      <p className="text-sm text-fg-2" aria-live="polite" data-testid="image-variant-summary">{status.summary}</p>
      {actions.showResult ? (
        <div className="grid grid-cols-2 gap-2 sm:gap-3">
          {([["Original", original, "Original photo"], ["Edited", edited, `Edited image: ${title}`]] as const).map(([cap, img, alt]) => (
            <figure key={cap} className="min-w-0 space-y-1">
              <ImageFrame image={img} alt={alt} size={source} className="lg:max-h-[360px]" />
              <figcaption className="text-xs text-muted">{cap}</figcaption>
            </figure>
          ))}
        </div>
      ) : null}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm" data-testid="image-variant-provenance">
        {rows.map((r) => (
          <div key={r.term} className="contents">
            <dt className="text-muted">{r.term}</dt>
            <dd className="break-words text-fg">{r.detail}</dd>
          </div>
        ))}
      </dl>
      {actions.decide && !seen ? (
        <DisabledReason id={waitId}>
          {original.isError || edited.isError
            ? "Approve once both images load. Reload the page to try again." : "Approve once both images have loaded."}
        </DisabledReason>
      ) : null}
      {actions.decide ? (
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <ActionButton variant="danger-outline" busy={reject.isPending} disabled={deciding} label="Reject" busyLabel="Rejecting"
            icon={<X aria-hidden />} onClick={() => run(reject)}>
            <span className="sr-only"> the edit: {title}</span>
          </ActionButton>
          <ActionButton busy={approve.isPending} disabled={deciding || !seen} label="Approve" busyLabel="Approving"
            icon={<Check aria-hidden />} aria-describedby={seen ? undefined : waitId} onClick={() => run(approve)}>
            <span className="sr-only"> the edit: {title}</span>
          </ActionButton>
        </div>
      ) : null}
      {error ? <ErrorNote error={error} /> : null}
    </Card>
  );
}

export function ImagesSection() {
  const assets = useMediaAssets();
  const variants = useImageVariants();
  const [picked, setPicked] = useState<string | null>(null);
  const photos = uploadedPhotos(assets.data, picked);
  const photoId = pickedPhoto(photos, picked);
  const photo = photos.find((item) => item.id === photoId) ?? null;
  const edits = variantsOf(variants.data, photoId);
  let body;
  if (assets.isPending) body = <LoadingRows rows={2} label="Loading your photos" />;
  else if (assets.isError) {
    body = <AccessOrError error={assets.error} retry={() => assets.refetch()}
      forbidden={["Owners edit the images", "Ask an owner of the business to upload and edit photos."]}
      missing={["Image editing is not switched on yet", "It needs to be set up for this business first."]} />;
  } else {
    body = (
      <TrayBody>
        <Card className="space-y-4">
          <p className="text-sm text-muted">Upload a product photo, then pick an edit. Nothing goes on your site until you approve it.</p>
          <UploadButton onUploaded={(asset) => setPicked(asset.id)} />
          {photos.length > 0 ? <PhotoPicker photos={photos} picked={photoId} onPick={setPicked} /> : null}
          {photo ? (
            <p className="text-xs text-meta" data-testid="image-photo-picked">
              Editing the photo uploaded {relativeTime(photo.createdAt).toLowerCase()}, {photo.width} by {photo.height} pixels.
            </p>
          ) : null}
          <GenerateForm photo={photo} />
        </Card>
        {variants.isPending ? <LoadingRows rows={2} label="Loading edits" /> : variants.isError ? (
          <ErrorNote error={variants.error} retry={() => variants.refetch()} />
        ) : photo && edits.length > 0 ? (
          <ul aria-label="Edits of this photo" className="grid gap-1.5 lg:gap-2">
            {edits.map((v) => <li key={v.id} data-testid="image-variant"><VariantCard variant={v} source={photo} /></li>)}
          </ul>
        ) : photo ? (
          <p className="card p-4 text-sm text-muted">No edits of this photo yet. Each one you make waits here for you to approve it.</p>
        ) : null}
      </TrayBody>
    );
  }
  return (
    <Tray aria-labelledby="site-images-title" className="mt-5" data-testid="site-images">
      <TrayHeader className="px-3 lg:px-4"><TrayTitle id="site-images-title">Images</TrayTitle></TrayHeader>
      {body}
    </Tray>
  );
}
