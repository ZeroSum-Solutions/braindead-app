"use client";

import { Globe } from "@phosphor-icons/react";
import { useMemo } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ErrorNote } from "@/components/ui/states";
import { isApiError, type ContactRecord, type IntakeItemRecord } from "@/lib/api";
import { useContactNames, useIntakeItems, useResources } from "@/lib/queries";
import { formatPhone } from "@/lib/utils";
import { isConflict, useEnv, useIntentMutation, when } from "./shared";

type Review = { kind: "link"; itemId: string; contactId: string } | { kind: "reject"; itemId: string };
const contactName = (list: ContactRecord[] | undefined, id: string) => {
  const c = list?.find((i) => i.id === id);
  return c ? c.displayName ?? c.email ?? formatPhone(c.phone) : null;
};

/** P-7: website bookings matching an existing email/phone wait for the owner to link or separate. */
export function WebsiteRequests() {
  const { api, keys, toast, inv } = useEnv();
  const items = useIntakeItems("possible_match");
  const matched = useMemo(() => items.data?.items.flatMap((i) => i.matchedContactIds) ?? [], [items.data]);
  const contacts = useContactNames(matched);
  const resources = useResources();

  const review = useIntentMutation({
    fn: (input: Review, req) => input.kind === "link"
      ? api.linkIntakeItem({ itemId: input.itemId, contactId: input.contactId }, req)
      : api.rejectIntakeItem(input.itemId, req),
    onSettled: () => void inv(keys.intakeAll, keys.bookingsAll, keys.contactsAll, keys.inboxAll),
    onSuccess: (item, input) => toast(input.kind === "link"
      ? `Linked the booking to ${contactName(contacts.data, input.contactId) ?? "the customer"}.`
      : `Kept ${item.submitted.name} apart from your customers.`),
    onError: (err) => { if (isConflict(err, "already_reviewed")) toast("Someone already reviewed this request.", "info"); },
  });

  if (items.isPending || items.isError || items.data.items.length === 0) {
    return items.isError ? (
      <div className="mb-5">
        <ErrorNote error={items.error} retry={() => items.refetch()}
          {...(isApiError(items.error, "network") ? { message: "Website bookings to review could not load." } : {})} />
      </div>
    ) : null;
  }
  const zoneFor = (item: IntakeItemRecord) =>
    resources.data?.find((r) => r.id === item.booking?.resourceId)?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

  return (
    <section aria-labelledby="website-requests-title" className="tray mb-4">
      <div className="flex flex-wrap items-center gap-2 px-3 pt-2 lg:px-4">
        <h2 id="website-requests-title" className="text-base leading-6 font-bold text-fg">Website bookings to review</h2>
        <Badge tone="warn">{items.data.items.length}</Badge>
      </div>
      <p className="mb-2.5 px-3 text-caption text-muted lg:px-4">
        These people booked on your website with an email or phone you already have. The time is held. Confirm who they are,
        or keep them separate.
      </p>
      {review.isError && !isConflict(review.error, "already_reviewed")
        ? <div className="mb-2"><ErrorNote error={review.error} /></div> : null}
      <ul className="grid gap-1.5 lg:gap-2">
        {items.data.items.map((item) => {
          const busy = review.isPending && review.variables?.itemId === item.id;
          return (
            <li key={item.id} data-testid="website-request" className="card p-4 lg:px-6 lg:py-5">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <Avatar name={item.submitted.name} size="sm" />
                <p className="font-bold text-fg">{item.submitted.name}</p>
                <Badge tone="accent"><Globe aria-hidden />Website</Badge>
                {item.booking ? <p className="tabular text-sm text-muted">{when(item.booking.startsAt, zoneFor(item))}</p> : null}
              </div>
              <p className="mt-1 text-sm text-fg-2">
                <span className="break-words">{item.submitted.email}</span>
                {item.submitted.phone ? <> · <span className="whitespace-nowrap">{formatPhone(item.submitted.phone)}</span></> : null}
              </p>
              {item.submitted.notes ? <p className="mt-1 text-sm text-muted">“{item.submitted.notes}”</p> : null}
              <div className="mt-3 flex flex-wrap gap-2 border-t border-border pt-3">
                {item.matchedContactIds.map((contactId) => (
                  <Button key={contactId} variant="secondary" disabled={busy} aria-busy={busy}
                    onClick={() => review.mutate({ kind: "link", itemId: item.id, contactId })}>
                    Same person as {contactName(contacts.data, contactId) ?? "this customer"}
                  </Button>
                ))}
                <Button variant="ghost" disabled={busy} onClick={() => review.mutate({ kind: "reject", itemId: item.id })}>
                  Different person
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
