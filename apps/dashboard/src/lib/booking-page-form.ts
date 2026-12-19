import type { BookingPageChanges, BookingPageSummary } from "@zs/contracts";

export const PAGE_TITLE_MAX = 200;
export const PAGE_DESCRIPTION_MAX = 2000;
export interface BookingPageForm { title: string; description: string }
export type BookingPageFormErrors = Partial<Record<keyof BookingPageForm, string>>;
export type BookingPageRead = { ok: true; changes: BookingPageChanges } | { ok: false; errors: BookingPageFormErrors };
export const BOOKING_PAGE_MESSAGES = {
  title: `Enter a title, up to ${PAGE_TITLE_MAX} characters.`,
  description: `A description can be up to ${PAGE_DESCRIPTION_MAX} characters.`,
} as const;

export const toBookingPageForm = (page: Pick<BookingPageSummary, "title" | "description">): BookingPageForm =>
  ({ title: page.title, description: page.description ?? "" });

export function readBookingPageForm(page: Pick<BookingPageSummary, "title" | "description">, form: BookingPageForm): BookingPageRead {
  const errors: BookingPageFormErrors = {};
  const changes: BookingPageChanges = {};
  // Trim/check only fields whose raw text changed so trailing spaces in stored values are not treated as edits.
  if (form.title !== page.title) {
    const title = form.title.trim();
    if (!title || [...title].length > PAGE_TITLE_MAX) errors.title = BOOKING_PAGE_MESSAGES.title;
    else if (title !== page.title) changes.title = title;
  }
  const prevDesc = page.description ?? "";
  if (form.description !== prevDesc) {
    const description = form.description.trim();
    if ([...description].length > PAGE_DESCRIPTION_MAX) errors.description = BOOKING_PAGE_MESSAGES.description;
    else if (description !== prevDesc) changes.description = description === "" ? null : description;
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, changes };
}

export function pageFieldFromIssuePath(path: string): keyof BookingPageForm | null {
  const [root, key] = path.split(".");
  return root === "changes" && (key === "title" || key === "description") ? key : null;
}
