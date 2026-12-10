import type { MetadataRoute } from "next";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      {
        userAgent: "*",
        allow: ["/", "/contact", "/privacy", "/terms"],
        disallow: [
          "/api/",
          "/admin/",
          "/dashboard",
          "/pos",
          "/inventory",
          "/sales",
          "/purchases",
          "/suppliers",
          "/transfers",
          "/reports",
          "/settings",
          "/billing",
          "/overview",
          "/profile",
          "/setup",
          "/choose-plan",
          "/invites",
          "/notifications",
          "/activity",
          "/customers",
          "/stock-alerts",
          "/stock-ledger",
          "/update-password",
          "/offline",
          "/sentry-example-page",
        ],
      },
    ],
    sitemap: "https://kazivida.com/sitemap.xml",
  };
}
