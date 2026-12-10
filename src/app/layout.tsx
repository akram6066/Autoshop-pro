import type { Metadata, Viewport } from "next";
import { Inter, Instrument_Serif, JetBrains_Mono } from "next/font/google";
import { headers } from "next/headers";
import "./globals.css";
import { ThemeProvider } from "@/components/ThemeProvider";
import { Providers } from "@/components/providers";
import { SITE_URL } from "@/lib/site";

// ─── Fonts ────────────────────────────────────────────────────────────────────

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-sans",
  display: "swap",
});

const instrumentSerif = Instrument_Serif({
  subsets: ["latin"],
  weight: "400",
  style: ["normal", "italic"],
  variable: "--font-display",
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-mono",
  display: "swap",
});

// ─── Metadata ─────────────────────────────────────────────────────────────────

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default:
      "Kazivida ERP — Inventory, Point of Sale & Multi-Branch Management",
    template: "%s | Kazivida ERP",
  },
  description:
    "Manage inventory, point of sale, purchases, suppliers, and multiple branches with Kazivida ERP — an offline-first business management platform.",
  openGraph: {
    type: "website",
    siteName: "Kazivida ERP",
    title: "Kazivida ERP — Know your stock. Close every sale.",
    description:
      "Manage inventory, sales, purchases, suppliers and multiple branches with one powerful business management platform.",
    images: [
      {
        url: "/marketing/pos-cart-retail.jpg",
        width: 2880,
        height: 1800,
        alt: "Kazivida ERP Business Dashboard",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "Kazivida ERP — Know your stock. Close every sale.",
    description:
      "Manage inventory, sales, purchases, suppliers and multiple branches with one powerful business management platform.",
    images: ["/marketing/pos-cart-retail.jpg"],
  },
  icons: {
    icon: [
      { url: "/favicon.svg?v=2", type: "image/svg+xml" },
      { url: "/favicon.ico?v=2", sizes: "16x16 32x32", type: "image/x-icon" },
      { url: "/icon-192.png?v=2", sizes: "192x192", type: "image/png" },
      { url: "/icon-512.png?v=2", sizes: "512x512", type: "image/png" },
    ],
    apple: [
      { url: "/apple-touch-icon.png?v=2", sizes: "180x180", type: "image/png" },
    ],
  },
  manifest: "/manifest.json",
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: "Kazivida ERP",
  },
  robots: {
    index: true,
    follow: true,
  },
};

export const viewport: Viewport = {
  themeColor: "#3b6ef5",
  width: "device-width",
  initialScale: 1,
};

// ─── Layout ───────────────────────────────────────────────────────────────────

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const nonce = (await headers()).get("x-nonce") ?? "";

  return (
    <html
      lang="en"
      nonce={nonce}
      className={`${inter.variable} ${instrumentSerif.variable} ${jetbrainsMono.variable} antialiased`}
      suppressHydrationWarning
      data-scroll-behavior="smooth"
    >
      <body>
        <ThemeProvider>
          <Providers>{children}</Providers>
        </ThemeProvider>
      </body>
    </html>
  );
}
