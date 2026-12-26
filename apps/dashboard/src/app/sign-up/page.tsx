import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { SignInView } from "@/components/shell/sign-in-view";
import { liveSetupFromEnv } from "@/lib/server/live-config";
import { signUpFromEnv } from "@/lib/server/sign-up";

export const metadata: Metadata = { title: "Sign up" };
/** Live, a build has the page only when sign-up was on for it (SU-1); the routes check again. The demo says that it needs none. */
export default function SignUpPage() {
  if (liveSetupFromEnv() !== null && signUpFromEnv() === null) notFound();
  return <SignInView flow="sign-up" signUp />;
}
