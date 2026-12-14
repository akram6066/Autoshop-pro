"use client";

import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";

/**
 * Whether the visitor of the marketing page is already signed in (and a
 * platform admin), so the nav can offer "Open app" / "Admin" instead of
 * forcing a redirect. Display hint only: the app and admin routes re-check
 * the session on the server.
 */
export function useLandingSession(): { signedIn: boolean; isAdmin: boolean } {
  const [state, setState] = useState({ signedIn: false, isAdmin: false });

  useEffect(() => {
    let cancelled = false;
    try {
      const supabase = createClient();
      supabase.auth.getSession().then(async ({ data: { session } }) => {
        if (cancelled || !session?.user) return;
        setState({ signedIn: true, isAdmin: false });
        const { data } = await supabase
          .from("profiles")
          .select("is_admin")
          .eq("id", session.user.id)
          .maybeSingle<{ is_admin: boolean | null }>();
        if (!cancelled && data?.is_admin === true) {
          setState({ signedIn: true, isAdmin: true });
        }
      });
    } catch {
      /* env missing or storage blocked: behave as signed out */
    }
    return () => {
      cancelled = true;
    };
  }, []);

  return state;
}
