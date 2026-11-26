import { Analytics } from "@vercel/analytics/next";
import "./globals.css";

export const metadata = {
  title: "ToolStack Clipper — Creator Studio",
  description: "Find the hook. Make the cut. Turn MP4 uploads and direct video URLs into up to three AI-selected, downloadable clips with ToolStack Clipper.",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className="h-full">
      <body className="min-h-full flex flex-col antialiased">
        {children}
        <Analytics />
      </body>
    </html>
  );
}
