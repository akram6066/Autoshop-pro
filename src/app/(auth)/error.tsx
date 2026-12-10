"use client";

import { ClassifiedErrorScreen } from "@/components/ClassifiedErrorScreen";

export default function AuthError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <ClassifiedErrorScreen
      error={error}
      reset={reset}
      backHref="/login"
      backLabel="Back to sign in"
    />
  );
}
