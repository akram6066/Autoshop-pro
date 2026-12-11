"use client";

import { ThemeProvider as NextThemesProvider, useTheme } from "next-themes";
import { Toaster } from "sonner";
import { useEffect, useRef, type ReactNode } from "react";

function ThemedToaster() {
  const { resolvedTheme } = useTheme();
  const layer = useRef<HTMLDivElement>(null);

  // A modal <dialog> sits in the browser's top layer, which nothing in the normal page can
  // cover, so a toast raised while one is open (e.g. "Permissions updated") would be hidden
  // behind it. Hosting the toasts in a manual popover puts them in the top layer too, and
  // re-showing it whenever a dialog opens keeps them above the newest dialog.
  useEffect(() => {
    const el = layer.current;
    if (!el || typeof el.showPopover !== "function") return;
    const raise = () => {
      try {
        if (el.matches(":popover-open")) el.hidePopover();
        el.showPopover();
      } catch {}
    };
    raise();
    const seen = new WeakSet<Element>();
    const observer = new MutationObserver((records) => {
      for (const r of records) {
        const t = r.target as Element;
        if (t.tagName === "DIALOG" && t.hasAttribute("open") && !seen.has(t)) {
          seen.add(t);
          raise();
        }
        if (t.tagName === "DIALOG" && !t.hasAttribute("open")) seen.delete(t);
      }
    });
    observer.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ["open"],
    });
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={layer}
      popover="manual"
      style={{
        position: "fixed",
        inset: 0,
        width: 0,
        height: 0,
        margin: 0,
        padding: 0,
        border: 0,
        overflow: "visible",
        background: "transparent",
        pointerEvents: "none",
      }}
    >
      <Toaster
        richColors
        position="top-right"
        theme={(resolvedTheme ?? "system") as "light" | "dark" | "system"}
      />
    </div>
  );
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  return (
    <NextThemesProvider attribute="class" defaultTheme="system" enableSystem>
      {children}
      <ThemedToaster />
    </NextThemesProvider>
  );
}
