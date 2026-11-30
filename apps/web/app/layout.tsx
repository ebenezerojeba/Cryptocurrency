import type { Metadata } from "next";
import { cookies } from "next/headers";
import { getLocale } from "next-intl/server";
import { brand } from "@/brand";
import "./globals.css";

export const metadata: Metadata = { title: { default: brand.name, template: `%s | ${brand.name}` } };
// Every page carries a per-request security nonce, so none can be prerendered.
export const dynamic = "force-dynamic";

export default async function Root({ children }: { children: React.ReactNode }) {
  const theme = (await cookies()).get("theme")?.value;
  return (
    <html lang={await getLocale()} data-theme={theme === "light" || theme === "dark" ? theme : undefined}>
      <body>{children}</body>
    </html>
  );
}
