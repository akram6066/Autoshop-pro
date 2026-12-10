import { Suspense } from "react";
import { redirect } from "next/navigation";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import LoginForm from "./components/LoginForm";
import AuthShowcase from "../_components/AuthShowcase";

export default async function LoginPage() {
  // Redirect authenticated users — already logged-in users visiting /login
  // should land on the app, not the login form.
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (user) redirect("/dashboard");

  return (
    <div className="min-h-screen flex bg-[var(--color-surface-1)] text-[var(--color-ink-primary)] selection:bg-brand-500/30 selection:text-brand-600 dark:selection:text-brand-200">
      {/* Left Pane - Form */}
      <div className="flex-1 flex items-center justify-center p-6 lg:p-12 relative z-10">
        <div className="w-full max-w-[420px]">
          <Suspense fallback={<div className="h-[400px]" />}>
            <LoginForm />
          </Suspense>
        </div>
      </div>

      <AuthShowcase variant="login" />
    </div>
  );
}
