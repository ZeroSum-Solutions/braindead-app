import { WEEKDAYS, type Weekday } from "@zs/contracts";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { WEEKDAY_NAMES, type DayHours } from "@/lib/business-profile";

const BLANK = { open: "", close: "" };

/** One switch and two times per day. `turnedOn` gives the times a day starts with (BP-16: blank by default). */
export function OpeningHoursRows({ idPrefix, hours, invalid, onDay, turnedOn = () => BLANK }: {
  idPrefix: string; hours: Record<Weekday, DayHours>; invalid: (day: Weekday) => boolean;
  onDay: (day: Weekday, next: DayHours) => void; turnedOn?: () => { open: string; close: string };
}) {
  return WEEKDAYS.map((day) => {
    const [entry, name, id, bad] = [hours[day], WEEKDAY_NAMES[day], `${idPrefix}-${day}`, invalid(day) ? (true as const) : undefined];
    return (
      <div key={day} className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-2" data-testid={`hours-${day}`}>
        <div className="flex w-36 items-center gap-1">
          <Switch id={id} aria-label={`Open on ${name}`} checked={entry.isOpen}
            onCheckedChange={(isOpen) => onDay(day, isOpen ? { isOpen, ...turnedOn() } : { isOpen, ...BLANK })} />
          <label htmlFor={id} className="text-sm text-fg">{name}</label>
        </div>
        {entry.isOpen ? (
          // Wide enough to read both times: on a phone they take their own line, and a very narrow one gets less padding.
          <div className="flex min-w-60 flex-1 items-center gap-2 max-[359px]:gap-1 max-[359px]:[&_input]:px-1.5">
            <Input type="time" aria-label={`${name} opens`} aria-invalid={bad} className="min-w-0 flex-1" value={entry.open}
              onChange={(e) => onDay(day, { ...entry, open: e.target.value })} />
            <span className="text-sm text-meta" aria-hidden>to</span>
            <Input type="time" aria-label={`${name} closes`} aria-invalid={bad} className="min-w-0 flex-1" value={entry.close}
              onChange={(e) => onDay(day, { ...entry, close: e.target.value })} />
          </div>
        ) : <span className="text-sm text-meta">Closed</span>}
      </div>
    );
  });
}
