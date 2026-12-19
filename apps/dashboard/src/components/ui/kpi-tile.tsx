"use client";

import { ArrowUpRight } from "@phosphor-icons/react";
import { animate, motion, useMotionValue, useTransform } from "motion/react";
import { type ChangeEvent, type PointerEvent, type ReactNode, type SyntheticEvent, useCallback, useEffect, useId, useState } from "react";
import { useReducedMotionLive } from "@/lib/motion";
import { cn } from "@/lib/utils";

export type KpiTileProps = {
  label: string; value?: number; delta?: number; format?: (value: number) => string;
  formatDelta?: (delta: number) => string; deltaLabel?: string; className?: string;
  valueTestId?: string; testId?: string; trend?: readonly number[]; trendLabels?: readonly string[];
  lowerIsBetter?: boolean; sparkline?: boolean; live?: boolean; scrub?: boolean; loading?: boolean;
  decoration?: ReactNode; children?: ReactNode;
};

export function deltaTone(delta: number, lowerIsBetter = false) {
  const direction = delta > 0 ? "up" : delta < 0 ? "down" : "flat";
  const tone = (direction === "up") === lowerIsBetter ? "negative" : "positive";
  return { direction, tone: direction === "flat" ? "neutral" : tone } as const;
}

const TONES = {
  negative: ["text-danger", "bg-danger-tint"],
  neutral: ["text-muted", "bg-tray"],
  positive: ["text-success", "bg-success-tint"],
} as const;
const DIR = { down: ["rotate-90", "Down"], flat: ["rotate-45", "No change"], up: ["rotate-0", "Up"] } as const;
const [W, H, PAD] = [100, 40, 3];
const EASE = [0.22, 1, 0.36, 1] as const;
const INSTANT = { duration: 0 } as const;
const tween = (duration: number) => ({ duration, ease: EASE });
const [ROLL, MORPH, DRAW] = [tween(0.6), tween(0.5), tween(0.9)] as const;
const CLS = {
  tile: "card card-live flex min-w-0 flex-col gap-3 p-4 text-fg lg:px-6 lg:py-5",
  value: "min-w-0 break-all font-extrabold text-[32px] text-fg tabular-nums leading-none tracking-display lg:text-[40px]",
  badge: "inline-flex min-h-[26px] items-center gap-0.5 rounded-pill px-2.5 font-bold text-xs tabular-nums",
  spark: "relative h-10 rounded-sm has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 " +
    "has-[:focus-visible]:outline-accent",
  dot: "pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-current motion-reduce:transition-none",
};
const decimal = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
type Point = { label: string; value: number; x: number; y: number };

function placePoints(trend: readonly number[], labels?: readonly string[]): Point[] {
  const kept = trend.flatMap((v, i) => (Number.isFinite(v) ? [{ label: labels?.[i] ?? "", value: v }] : []));
  const min = Math.min(...kept.map((p) => p.value));
  const span = Math.max(...kept.map((p) => p.value)) - min;
  const step = (W - PAD * 2) / Math.max(kept.length - 1, 1);
  return kept.map(({ label, value }, i) => ({
    label: label || `${i + 1} of ${kept.length}`, value, x: PAD + i * step,
    y: span ? H - PAD - ((value - min) / span) * (H - PAD * 2) : H / 2,
  }));
}
const spot = (p: Point) => ({ left: `${(p.x / W) * 100}%`, top: `${(p.y / H) * 100}%` });

export function KpiTile({
  label, value, format = decimal.format, delta, deltaLabel, lowerIsBetter = false, trend = [], trendLabels,
  sparkline = true, live = false, scrub = true, decoration, loading = false, className,
  formatDelta = (d) => `${Math.abs(d).toFixed(1)}%`, valueTestId, testId, children,
}: KpiTileProps) {
  const reduced = useReducedMotionLive();
  const id = useId();
  const [active, setActive] = useState<number | null>(null);
  const points = placePoints(trend, trendLabels);
  const last = points.length - 1;
  if (active !== null && (loading || last < 1)) setActive(null);
  const at = active === null || last < 1 ? null : Math.min(active, last);
  const point = at === null ? undefined : points[at];
  const end = points[last];
  const isEmpty = value === undefined || !Number.isFinite(value);
  const hasDelta = delta !== undefined && Number.isFinite(delta) && !isEmpty;
  const { direction, tone } = deltaTone(hasDelta ? delta : 0, lowerIsBetter);
  const [toneText, toneTint] = TONES[tone];
  const [turn, word] = DIR[direction];
  const target = isEmpty ? 0 : value;
  const shown = useMotionValue(target);
  const text = useTransform(() => (point ? format(point.value) : isEmpty ? "—" : format(shown.get())));
  useEffect(() => { const roll = animate(shown, target, reduced ? INSTANT : ROLL); return () => roll.stop(); }, [reduced, shown, target]);

  const pick = useCallback((event: PointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const x = ((event.clientX - box.left) / Math.max(box.width, 1)) * W;
    const index = Math.round(((x - PAD) / (W - PAD * 2)) * last);
    setActive(last < 1 ? null : Math.min(Math.max(index, 0), last));
  }, [last]);
  const letGo = useCallback((event: SyntheticEvent) => {
    const other = event.type === "blur" ? ":hover" : ":focus-within";
    return event.currentTarget.closest("[data-slot=kpi-tile]")?.matches(other) || setActive(null);
  }, []);
  const scrubbing = active !== null;
  useEffect(() => {
    if (!scrubbing) return;
    const dismiss = ({ key }: globalThis.KeyboardEvent) => key === "Escape" && setActive(null);
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, [scrubbing]);

  const line = points.map((p, i) => `${i ? "L" : "M"}${p.x} ${p.y}`).join(" ");
  const area = end ? `${line} L${end.x} ${H} L${PAD} ${H} Z` : "";
  const read = point ?? end;
  const t = reduced ? INSTANT : MORPH;

  return (
    <section aria-busy={loading || undefined} aria-labelledby={`${id}-label`} className={cn(CLS.tile, className)}
      data-slot="kpi-tile" data-testid={testId} onPointerLeave={scrub ? letGo : undefined}>
      {decoration}
      <h2 className="truncate font-bold text-muted text-sm" id={`${id}-label`}>{label}</h2>
      {loading ? ["h-8 w-28", "h-3 w-20", "h-10"].map((s) => (
        <span className={cn("skeleton block", s)} data-slot="kpi-skeleton" key={s} />
      )) : (
        <>
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <motion.span aria-hidden="true" className={cn(CLS.value, isEmpty && !point && "text-muted")} data-slot="kpi-value">
              {text}
            </motion.span>
            {isEmpty ? null : <span className="sr-only" data-testid={valueTestId}>{format(value)}</span>}
            {hasDelta ? (
              <span className={cn(CLS.badge, toneText, toneTint)} data-direction={direction} data-slot="kpi-delta" data-tone={tone}>
                <span className="sr-only">{`${word} `}</span>
                <ArrowUpRight aria-hidden="true" weight="bold"
                  className={cn("size-3.5 transition-transform duration-500 motion-reduce:transition-none", toneText, turn)} />
                {formatDelta(delta)}
              </span>
            ) : null}
          </div>
          <p className="-mt-1.5 min-h-4 text-pretty text-meta text-xs" data-slot="kpi-caption">
            {point ? point.label : isEmpty ? "No data yet" : deltaLabel}
          </p>
          {sparkline ? (
            <div className={cn(CLS.spark, hasDelta ? toneText : "text-accent")} data-slot="kpi-sparkline">
              <svg aria-hidden="true" className="block size-full touch-pan-y overflow-visible" preserveAspectRatio="none"
                viewBox={`0 0 ${W} ${H}`} onPointerDown={scrub ? pick : undefined} onPointerMove={scrub ? pick : undefined}>
                <defs>
                  <linearGradient id={`${id}-fill`} x1="0" x2="0" y1="0" y2="1">
                    <stop offset="0" stopColor="currentColor" stopOpacity={0.2} />
                    <stop offset="1" stopColor="currentColor" stopOpacity={0} />
                  </linearGradient>
                  <clipPath id={`${id}-clip`}>
                    <motion.rect animate={{ width: W + PAD * 2 }} data-slot="kpi-sweep" height={H + PAD * 2}
                      initial={{ width: 0 }} key={String(reduced)} transition={reduced ? INSTANT : DRAW} x={-PAD} y={-PAD} />
                  </clipPath>
                </defs>
                {points.length < 2 ? (
                  <path className="stroke-current opacity-50 [stroke-dasharray:3_4]"
                    d={`M${PAD} ${H / 2} H${W - PAD}`} vectorEffect="non-scaling-stroke" />
                ) : (
                  <g clipPath={`url(#${id}-clip)`}>
                    <motion.path animate={{ d: area }} fill={`url(#${id}-fill)`}
                      initial={false} key={`a-${points.length}-${reduced}`} transition={t} />
                    <motion.path animate={{ d: line }} data-slot="kpi-line" fill="none"
                      initial={false} key={`l-${points.length}-${reduced}`} stroke="currentColor"
                      strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                      transition={t} vectorEffect="non-scaling-stroke" />
                  </g>
                )}
              </svg>
              {live && points.length > 1 && end ? (
                <span className={cn(CLS.dot, "transition-[left,top] duration-500")} style={spot(end)}>
                  <span className="absolute inset-0 animate-ping rounded-full bg-current motion-reduce:hidden" data-slot="kpi-pulse" />
                </span>
              ) : null}
              {point ? (
                <span className={cn(CLS.dot, "size-2.5 border-2 border-surface")} data-slot="kpi-point" style={spot(point)} />
              ) : null}
              {scrub && points.length > 1 && read ? (
                <input aria-label={`${label} trend`} aria-valuetext={`${read.label}: ${format(read.value)}`} className="sr-only"
                  max={last} onBlur={letGo} onChange={(e: ChangeEvent<HTMLInputElement>) => setActive(Number(e.target.value))}
                  onFocus={() => setActive((now) => now ?? last)} type="range" value={at ?? last} />
              ) : null}
            </div>
          ) : null}
          {children}
        </>
      )}
    </section>
  );
}
export default KpiTile;
