import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { ArticleIndex } from "@/components/articles";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations("academy"))("title") };
}

export default function Academy(props: {
  searchParams: Promise<{ topic?: string | string[]; q?: string | string[] }>;
}) {
  return <ArticleIndex section="ACADEMY" searchParams={props.searchParams} />;
}
