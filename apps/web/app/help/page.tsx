import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { ArticleIndex } from "@/components/articles";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations("help"))("title") };
}

export default function Help(props: { searchParams: Promise<{ topic?: string | string[]; q?: string | string[] }> }) {
  return <ArticleIndex section="HELP" searchParams={props.searchParams} />;
}
