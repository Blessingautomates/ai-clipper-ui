import { Analytics } from "@vercel/analytics/next";
import "./globals.css";

export const metadata = {
  title: "ToolStack Clipper",
  description: "AI-Powered Video Clipping Application",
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
