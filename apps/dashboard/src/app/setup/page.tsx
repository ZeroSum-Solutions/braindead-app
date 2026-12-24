import type { Metadata } from "next";
import { Suspense } from "react";
import { SetupView } from "@/components/setup/setup-view";

export const metadata: Metadata = { title: "Setup" };
export default function SetupPage() { return <Suspense><SetupView /></Suspense>; }
