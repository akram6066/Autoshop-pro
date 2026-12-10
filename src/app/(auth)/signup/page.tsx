import { Suspense } from "react";
import { redirect } from "next/navigation";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import SignupForm from "./components/SignupForm";
import AuthShowcase from "../_components/AuthShowcase";

export default async function SignupPage() {
  // Redirect authenticated users — they have no reason to see the signup form.
  // After email confirmation the callback sets a session; on the next visit to
  // /signup the user is already logged in and gets sent straight to /dashboard
  // (which the layout's init() redirects to /setup for new users with no shop).
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (user) redirect("/dashboard");

  return (
    <div className="min-h-screen flex bg-[var(--color-surface-1)] text-[var(--color-ink-primary)] selection:bg-brand-500/30 selection:text-brand-600 dark:selection:text-brand-200">
      <AuthShowcase variant="signup" />

      {/* Right Pane - Form */}
      <div className="flex-1 flex items-center justify-center p-6 lg:p-12 relative z-10">
        <div className="w-full max-w-[420px]">
          <Suspense fallback={<div className="h-[400px]" />}>
            <SignupForm />
          </Suspense>
        </div>
      </div>
    </div>
  );
}
