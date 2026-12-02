import { article } from "@platform/support";
import type { Metadata } from "next";
import { ArticleView } from "@/components/articles";
import { services } from "@/lib/server";

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const a = await article(services().pool, "ACADEMY", (await params).slug);
  return a ? { title: a.title, description: a.summary } : {};
}

export default async function AcademyArticle({ params }: { params: Promise<{ slug: string }> }) {
  return <ArticleView section="ACADEMY" slug={(await params).slug} />;
}
