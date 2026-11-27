import type { Viewport } from "next";
import { Analytics } from "@vercel/analytics/next";
import { studioPreferencesScript } from "@/lib/studio-preferences";
import "./globals.css";
import "./darkroom.css";
import "./studio-sidebar.css";

export const metadata = {
  title: "ToolStack Clipper — Creator Studio",
  description: "Turn MP4 uploads, YouTube videos, and direct video URLs into up to three downloadable clips with ToolStack Clipper.",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1 };

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className="h-full" data-theme="light" data-studio-rail="expanded" suppressHydrationWarning>
      <head><script dangerouslySetInnerHTML={{ __html: studioPreferencesScript }} /></head>
      <body className="min-h-full flex flex-col antialiased">
        {children}
        <Analytics />
      </body>
    </html>
  );
}
