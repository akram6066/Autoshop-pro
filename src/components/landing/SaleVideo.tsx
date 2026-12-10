"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

function subscribeReducedMotion(onChange: () => void): () => void {
  const query = window.matchMedia(REDUCED_MOTION);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

interface SaleVideoProps {
  src: string;
  poster: string;
  width: number;
  height: number;
  /** Text description for screen-reader users. */
  label: string;
}

/**
 * Looping, muted product demo. It plays only while visible, and never autoplays for people who
 * prefer reduced motion (they get the poster plus native controls).
 */
export default function SaleVideo({
  src,
  poster,
  width,
  height,
  label,
}: SaleVideoProps) {
  const ref = useRef<HTMLVideoElement>(null);
  const reduceMotion = useSyncExternalStore(
    subscribeReducedMotion,
    () => window.matchMedia(REDUCED_MOTION).matches,
    () => false,
  );

  useEffect(() => {
    const video = ref.current;
    if (!video || reduceMotion) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) void video.play().catch(() => undefined);
        else video.pause();
      },
      { threshold: 0.4 },
    );
    observer.observe(video);
    return () => observer.disconnect();
  }, [reduceMotion]);

  return (
    <video
      ref={ref}
      className="block h-auto w-full"
      width={width}
      height={height}
      poster={poster}
      muted
      loop
      playsInline
      preload="metadata"
      controls={reduceMotion}
      aria-label={label}
    >
      <source src={src} type="video/webm" />
    </video>
  );
}
