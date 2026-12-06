import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Arb scanner",
  description: "Sports betting arbitrage scanner and stake calculator",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en-AU">
      <body>{children}</body>
    </html>
  );
}
