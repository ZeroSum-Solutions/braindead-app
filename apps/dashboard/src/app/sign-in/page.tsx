import type { Metadata } from "next";
import { SignInView } from "@/components/shell/sign-in-view";
import { signUpFromEnv } from "@/lib/server/sign-up";

export const metadata: Metadata = { title: "Sign in" };
/** Built with the switch, like the live or demo mode, so the page stays static and opens offline. */
export default function SignInPage() { return <SignInView signUp={signUpFromEnv() !== null} />; }
