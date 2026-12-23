import type { Metadata } from "next";

import { SignInForm } from "@/components/sign-in-form";

/**
 * The public landing (M6a-2): a short pitch plus the email/password sign-in
 * form. Stays a valid static page under Cache Components — no request-time
 * data anywhere here; the form is a client component that POSTs to
 * better-auth's own endpoint (see src/components/sign-in-form.tsx).
 */

export const metadata: Metadata = {
  title: "Weekroost — shared weeks for your family",
  description:
    "One cabin, many family lines. Weekroost rotates the season fairly and keeps every stay in one place.",
};

export default function Home() {
  return (
    <main className="flex flex-1 flex-col items-center justify-center bg-zinc-50 px-6 py-16 font-sans dark:bg-black">
      <div className="w-full max-w-md">
        <h1 className="mb-2 text-3xl font-semibold tracking-tight text-black dark:text-zinc-50">
          Weekroost
        </h1>
        <p className="mb-8 text-lg leading-8 text-zinc-600 dark:text-zinc-400">
          One cabin in the pines, three family lines, fifty-two weeks a year.
          Weekroost rotates the season fairly and keeps every stay in one
          place.
        </p>
        <SignInForm />
      </div>
    </main>
  );
}
