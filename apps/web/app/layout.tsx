import type { Metadata, Viewport } from "next";
import { IBM_Plex_Sans, IBM_Plex_Mono } from "next/font/google";
import "./globals.css";
import { Providers } from "./providers";
import { RegisterServiceWorker } from "@/components/pwa/RegisterServiceWorker";

const plexSans = IBM_Plex_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-plex-sans",
  display: "swap",
});

const plexMono = IBM_Plex_Mono({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--font-plex-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Lyra",
  description: "Self-hosted AI video editor",
  // Standalone/home-screen launch on iOS so the editor gets the full viewport.
  appleWebApp: { capable: true, statusBarStyle: "black-translucent", title: "Lyra" },
  // Installable on Android with a share target: "Share to Lyra" from Photos
  // lands clips on the Quick Cut page (public/manifest.webmanifest, public/sw.js).
  manifest: "/manifest.webmanifest",
};

/**
 * Editor viewport. `maximumScale: 1` disables pinch/double-tap zoom — on a
 * timeline every drag would otherwise race the browser's zoom gesture, and the
 * editor has its own zoom control. `viewportFit: "cover"` lets the shell paint
 * under the notch/home indicator; the safe-area insets in globals.css keep
 * controls clear of them.
 */
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
  themeColor: "#0b0b0d",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html
      lang="en"
      className={`dark ${plexSans.variable} ${plexMono.variable}`}
    >
      <body className="min-h-[100dvh] overscroll-none bg-bg-0 text-ink-0 antialiased">
        <Providers>{children}</Providers>
        <RegisterServiceWorker />
      </body>
    </html>
  );
}
