"use client";

import { useRef, useState, type KeyboardEvent } from "react";
import Image from "next/image";
import { Check } from "lucide-react";
import { BrowserFrame, ButtonLink, Section, SectionHeader } from "./ui";
import { SCREENS, SCREEN_SIZE } from "./screens";
import SaleVideo from "./SaleVideo";

export default function ERPDashboardShowcase() {
  const [index, setIndex] = useState(0);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const current = SCREENS[index];
  const Icon = current.icon;

  const focusTab = (next: number) => {
    const wrapped = (next + SCREENS.length) % SCREENS.length;
    setIndex(wrapped);
    tabRefs.current[wrapped]?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowRight") {
      e.preventDefault();
      focusTab(index + 1);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      focusTab(index - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      focusTab(0);
    } else if (e.key === "End") {
      e.preventDefault();
      focusTab(SCREENS.length - 1);
    }
  };

  return (
    <Section id="showcase" tone="muted" labelledBy="showcase-title">
      <SectionHeader
        id="showcase-title"
        eyebrow="Inside Kazivida"
        title="The screens your team will use every day"
        intro="These are real screens from the app, shown with sample shop data."
      />

      <div
        role="tablist"
        aria-label="Kazivida screens"
        onKeyDown={onKeyDown}
        className="-mx-4 mb-8 flex gap-2 overflow-x-auto px-4 pb-1 sm:mx-0 sm:flex-wrap sm:justify-center sm:overflow-visible sm:px-0"
      >
        {SCREENS.map((screen, i) => {
          const TabIcon = screen.icon;
          const selected = i === index;
          return (
            <button
              key={screen.id}
              ref={(el) => {
                tabRefs.current[i] = el;
              }}
              type="button"
              role="tab"
              id={`tab-${screen.id}`}
              aria-selected={selected}
              aria-controls={`panel-${screen.id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => setIndex(i)}
              className={`inline-flex flex-shrink-0 items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500 ${
                selected
                  ? "bg-brand-500 text-white shadow-sm"
                  : "border border-black/10 bg-white text-ink-secondary hover:text-ink-primary"
              }`}
            >
              <TabIcon size={16} aria-hidden="true" />
              {screen.label}
            </button>
          );
        })}
      </div>

      <div
        role="tabpanel"
        id={`panel-${current.id}`}
        aria-labelledby={`tab-${current.id}`}
        className="grid items-center gap-8 lg:grid-cols-12 lg:gap-10"
      >
        <div className="min-w-0 lg:col-span-4">
          <span className="mb-4 inline-flex items-center gap-2 rounded-full bg-brand-50 px-3 py-1 text-xs font-semibold text-brand-700">
            <Icon size={14} aria-hidden="true" />
            {current.label}
          </span>
          <h3 className="text-xl font-bold tracking-tight text-balance sm:text-2xl">
            {current.title}
          </h3>
          <p className="mt-3 text-[15px] leading-relaxed text-ink-secondary">
            {current.description}
          </p>
          <ul className="mt-5 space-y-3">
            {current.highlights.map((item) => (
              <li
                key={item}
                className="flex items-start gap-2.5 text-sm font-medium"
              >
                <span className="mt-0.5 flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full bg-brand-50 text-brand-500">
                  <Check size={12} aria-hidden="true" />
                </span>
                {item}
              </li>
            ))}
          </ul>
          <ButtonLink href="/signup" size="md" arrow className="mt-7">
            Create your account
          </ButtonLink>
        </div>

        <div className="min-w-0 lg:col-span-8">
          <BrowserFrame url={current.url}>
            {current.video ? (
              <SaleVideo
                key={current.id}
                src={current.video.src}
                poster={current.src}
                width={current.video.width}
                height={current.video.height}
                label={current.video.label}
              />
            ) : (
              // On phones the still is shown at a readable size and can be swiped sideways.
              <div
                className="overflow-x-auto overscroll-x-contain"
                role="group"
                aria-label={`${current.label} screenshot, scroll sideways to see all of it`}
                tabIndex={0}
              >
                <Image
                  key={current.id}
                  src={current.src}
                  alt={current.alt}
                  width={SCREEN_SIZE.width}
                  height={SCREEN_SIZE.height}
                  sizes="(max-width: 640px) 820px, (max-width: 1024px) 92vw, 760px"
                  className="block h-auto w-[820px] max-w-none sm:w-full sm:max-w-full"
                />
              </div>
            )}
          </BrowserFrame>
          {current.video ? null : (
            <p className="mt-3 text-center text-xs text-ink-tertiary sm:hidden">
              Swipe the screenshot sideways to see more
            </p>
          )}
        </div>
      </div>
    </Section>
  );
}
