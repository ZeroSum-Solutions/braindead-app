"use client";

import { CaretRight, Plus } from "@phosphor-icons/react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState, type FormEvent, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ViewTabs } from "@/components/ui/segmented";
import { EmptyState, ErrorNote, LoadingRows, PageHeader } from "@/components/ui/states";
import { isApiError, type NewContact } from "@/lib/api";
import { useDialogGeneration } from "@/lib/dialog-generation";
import { useContacts, useDebouncedValue, useEnrichmentProposals } from "@/lib/queries";
import { PipelineBoard } from "./pipeline-board";
import { ContactSummary, FormDialog, nameOf, SearchInput, TextField, useEnv, useIntentMutation, useResetOnOpen } from "./shared";
import { WebsiteRequests } from "./website-requests";

const EMPTY_FORM = { name: "", email: "", phone: "" };

export function CustomersView() {
  const view = useSearchParams().get("view") === "pipeline" ? "pipeline" : "contacts";
  const [adding, setAdding] = useState(false), count = useEnrichmentProposals().data?.length ?? 0;
  return (
    <><PageHeader title="Customers" description="Everyone you work with, and where each deal stands."
        actions={<Button onClick={() => setAdding(true)}><Plus aria-hidden />Add customer</Button>} />
      <ViewTabs label="Customers views" current={view} className="mb-5" tabs={[
        { id: "contacts", label: "Contacts", href: "/customers" },
        { id: "pipeline", label: "Pipeline", href: "/customers?view=pipeline" }]} />
      {count > 0 ? (
        <Link href="/customers/enrichment" className="-ml-2 mb-3 inline-flex min-h-11 items-center gap-2 rounded-sm px-2 text-sm
          font-medium text-fg-2 hover:text-fg">Company details to review
          <Badge tone="warn">{count}<span className="sr-only"> waiting</span></Badge><CaretRight size={14} aria-hidden /></Link>
      ) : null}
      {view === "pipeline" ? <PipelineBoard /> : <ContactList queue={<WebsiteRequests />} />}
      <AddContactDialog open={adding} onOpenChange={setAdding} /></>
  );
}

function ContactList({ queue }: { queue?: ReactNode }) {
  const [search, setSearch] = useState(""), settled = useDebouncedValue(search.trim(), 250);
  const contacts = useContacts(settled), items = contacts.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <section aria-labelledby="contacts-title"><h2 id="contacts-title" className="sr-only">Contacts</h2>
      <div className="mb-4 max-w-md"><SearchInput id="contact-search" label="Search customers" value={search} onChange={setSearch} /></div>
      {search.trim() === "" ? queue : null}
      {contacts.isPending ? <LoadingRows rows={6} label="Loading customers" />
        : contacts.isError && !contacts.isFetchNextPageError ? <ErrorNote error={contacts.error} retry={() => contacts.refetch()} />
        : items.length === 0 ? (
          <EmptyState title={settled ? "No customers match" : "No customers yet"}>
            {settled ? "Check the spelling, or add them as a new customer." : "Add your first customer to start a record."}
          </EmptyState>
        ) : <>
          <div className="tray"><ul className="card divide-y divide-border overflow-hidden" aria-busy={contacts.isFetching}>
            {items.map((c) => <li key={c.id}><Link href={`/customers/${c.id}`}
              className="focus-inset flex min-h-16 items-center gap-3 px-4 py-3 transition-quick hover:bg-inset">
              <ContactSummary contact={c} /><CaretRight size={16} aria-hidden className="text-meta" /></Link></li>)}
          </ul></div>
          {contacts.isFetchNextPageError ? <div className="mt-3">
            <ErrorNote error={contacts.error} retry={() => contacts.fetchNextPage()} /></div> : null}
          {contacts.hasNextPage ? <div className="mt-3 flex justify-center">
            <Button variant="secondary" onClick={() => contacts.fetchNextPage()} disabled={contacts.isFetchingNextPage}>
              {contacts.isFetchingNextPage ? "Loading…" : "Show more customers"}</Button></div> : null}
        </>}
    </section>
  );
}

function AddContactDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { api, qc, keys, toast, inv } = useEnv(), router = useRouter();
  const [form, setForm] = useState(EMPTY_FORM), generation = useDialogGeneration(open);
  const save = useIntentMutation({
    fn: ({ input }: { input: NewContact; generation: number }, req) => api.createOrFindContact(input, req),
    intentOf: (a) => a.input,
    onSuccess: ({ contact, created }, attempt) => {
      void inv(keys.contactsAll, keys.resultsAll); qc.setQueryData(keys.contact(contact.id), contact);
      const name = nameOf(contact, "customer"), who = contact.displayName ?? "This person";
      const base = created ? `Added ${name}.` : `${who} is already a customer.`, tone = created ? "success" : "info";
      if (!generation.isCurrent(attempt.generation)) { if (generation.isClosed()) toast(base, tone); return; }
      onOpenChange(false); setForm(EMPTY_FORM);
      toast(created ? base : `${base} Opened their record.`, tone, { keepOnNavigate: true });
      router.push(`/customers/${contact.id}${created ? "" : "?existing=1"}`);
    },
  });
  useResetOnOpen(open, save.reset);
  const field = isApiError(save.error, "validation") ? save.error.field ?? "identity" : "";
  const bad = (name: "email" | "phone") => field === name || field === "identity";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    save.mutate({
      input: { displayName: form.name.trim() || null, email: form.email.trim() || null, phone: form.phone.trim() || null },
      generation: generation.current(),
    });
  };
  return (
    <FormDialog open={open} onOpenChange={(next) => { onOpenChange(next); if (!next) save.reset(); }}
      title="Add a customer" description="An email or a phone number is enough. We check for an existing record first."
      onSubmit={submit} submitLabel="Save customer" submitDisabled={save.isPending} busy={save.isPending}>
      <TextField id="contact-name" label="Name" autoComplete="name" value={form.name}
        onChange={(e) => setForm({ ...form, name: e.target.value })} />
      <TextField id="contact-email" label="Email" type="email" inputMode="email" autoComplete="email" value={form.email}
        invalid={bad("email")} aria-describedby={bad("email") ? "contact-error" : undefined}
        onChange={(e) => setForm({ ...form, email: e.target.value })} />
      <TextField id="contact-phone" label="Phone" type="tel" inputMode="tel" autoComplete="tel" value={form.phone}
        invalid={bad("phone")} aria-describedby={bad("phone") ? "contact-phone-hint contact-error" : "contact-phone-hint"}
        onChange={(e) => setForm({ ...form, phone: e.target.value })}
        hint={<p id="contact-phone-hint" className="mt-1 text-xs text-meta">With country code, like +1 212 555 0142.</p>} />
      {save.isError ? <div id="contact-error"><ErrorNote error={save.error} /></div> : null}
    </FormDialog>
  );
}
