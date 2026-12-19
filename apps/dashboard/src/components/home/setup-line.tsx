"use client";

import Link from "next/link";
import { LINK_CLS } from "@/components/account/shared";
import { useSetup } from "@/lib/queries";
import { MANAGE_BUSINESS, useCan } from "@/lib/session";

const CLS = "mb-4 text-body text-muted lg:mb-6";

export function SetupLine() {
  const setup = useSetup();
  const owner = useCan(MANAGE_BUSINESS);
  if (setup.isError && !setup.data) {
    return (
      <p className={CLS} data-testid="setup-line-error" role="status">
        Your setup status didn&apos;t load.{" "}
        <button type="button" onClick={() => void setup.refetch()} className={LINK_CLS}>Try again</button>
      </p>
    );
  }
  if (!setup.data || setup.data.applied !== null) return null;
  return (
    <p className={CLS} data-testid="setup-line">
      {owner
        ? <>Your business isn&apos;t set up yet. <Link href="/setup" className={LINK_CLS}>Choose a template</Link></>
        : "Your owner hasn't finished setup yet."}
    </p>
  );
}
