import type { Metadata } from "next";
import { ExportView } from "@/components/account/export-view";

export const metadata: Metadata = { title: "Export your data" };
export default function ExportPage() { return <ExportView />; }
