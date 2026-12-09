import type { Metadata, Viewport } from "next";
import { fontVariables } from "../fonts";
import { SiteHeader } from "@/components/layout/SiteHeader";
import { SiteFooter } from "@/components/layout/SiteFooter";
import { SITE_DESCRIPTION, SITE_NAME, SITE_URL } from "@/lib/site";
import { ReleaseBadge } from "@/components/layout/ReleaseBadge";
import { Suspense } from "react";
import "../globals.css";


export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: { default: "mawica. | Bring your wishes to life", template: "%s" },
  description: SITE_DESCRIPTION,
  alternates: { canonical: "/" },
  // File conventions (app/favicon.ico, icon.png, apple-icon.png) supply the tab and home-screen icons.
  // Keep metadata as a fallback for older crawlers and for card routes that share the same brand mark.
  icons: {
    icon: [{ url: "/brand/mawica-icon-192.png", type: "image/png", sizes: "192x192" }],
    apple: [{ url: "/brand/mawica-app-icon.png", type: "image/png", sizes: "1254x1254" }],
  },
  manifest: "/site.webmanifest",
  openGraph: { type: "website", siteName: SITE_NAME, locale: "en_AU", title: "mawica. | Bring your wishes to life", description: SITE_DESCRIPTION, url: "/" },
  twitter: { card: "summary_large_image", title: "mawica. | Bring your wishes to life", description: SITE_DESCRIPTION },
  // Indexing follows the runtime release setting (MAWICA_RELEASE): X-Robots-Tag from src/proxy.ts, robots.txt and the sitemap.
  // A robots tag here would be fixed at build time, so the marketing pages carry none.
};

export const viewport: Viewport = { themeColor: "#FFF8F4" };

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={fontVariables}>
      <body className="min-h-dvh flex flex-col">
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:rounded-full focus:bg-midnight focus:px-5 focus:py-3 focus:text-ivory"
        >
          Skip to content
        </a>
        <SiteHeader badge={<Suspense fallback={null}><ReleaseBadge /></Suspense>} />
        <main id="main" className="flex-1">{children}</main>
        <SiteFooter />
      </body>
    </html>
  );
}
