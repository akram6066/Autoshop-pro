"use client";

import { useEffect, useState } from "react";
import { MessageCircle } from "lucide-react";
import { ButtonLink } from "./ui";
import { WHATSAPP_URL } from "./contact";

/** Phone-only bar with the two main actions, shown once the hero has scrolled out of view. */
export default function MobileStickyCta() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const onScroll = () => setVisible(window.scrollY > 640);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  return (
    <div
      aria-hidden={!visible}
      className={`fixed inset-x-0 bottom-0 z-40 border-t border-black/10 bg-white/95 px-4 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-3 shadow-[0_-8px_24px_-12px_rgba(11,13,18,0.2)] backdrop-blur transition-transform duration-200 lg:hidden ${
        visible ? "translate-y-0" : "pointer-events-none translate-y-full"
      }`}
    >
      <div className="mx-auto flex max-w-md gap-3">
        <ButtonLink href="/signup" size="md" className="flex-1" arrow>
          Start free
        </ButtonLink>
        <ButtonLink
          href={WHATSAPP_URL}
          size="md"
          variant="secondary"
          external
          className="flex-1"
        >
          <MessageCircle
            size={16}
            className="text-success"
            aria-hidden="true"
          />
          WhatsApp
        </ButtonLink>
      </div>
    </div>
  );
}
