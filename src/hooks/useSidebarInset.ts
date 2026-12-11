"use client";

import { useEffect, useState } from "react";

/**
 * Pixels taken by the side panel on large screens (0 when it is hidden, e.g. on phones).
 * A full-screen modal adds this plus a margin as left padding so it is centred in the space
 * to the right of the panel. The panel can be opened or collapsed (it animates its width)
 * while the modal is showing, so this follows it instead of measuring once.
 */
export function useSidebarInset(): number {
  const [inset, setInset] = useState(0);
  useEffect(() => {
    const aside = document.querySelector(
      "aside[aria-label='Sidebar navigation']",
    );
    const measure = () =>
      setInset(aside ? Math.round(aside.getBoundingClientRect().right) : 0);
    measure();
    const observer = aside ? new ResizeObserver(measure) : null;
    if (aside) observer?.observe(aside);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  return inset;
}
