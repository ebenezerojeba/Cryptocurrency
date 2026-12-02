import { article, articles, blocks, type Section, TOPICS } from "@platform/support";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getLocale, getTranslations } from "next-intl/server";
import type { TextareaHTMLAttributes } from "react";
import { PublicPage } from "@/components/ui";
import { services } from "@/lib/server";

export function Area({
  label,
  hint,
  ...area
}: { label: string; hint?: string; name: string } & TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const id = area.id ?? area.name;
  return (
    <div className="grid gap-1">
      <label htmlFor={id} className="font-medium">
        {label}
      </label>
      <textarea {...area} id={id} className="field" aria-describedby={hint ? `${id}-hint` : undefined} />
      {hint && (
        <p id={`${id}-hint`} className="text-sm text-muted">
          {hint}
        </p>
      )}
    </div>
  );
}

/** Text written by people, shown as plain text. Line breaks are kept; nothing becomes a link or markup. */
export function Written({ text }: { text: string }) {
  return <p className="whitespace-pre-wrap wrap-anywhere">{text}</p>;
}

const BASE = { HELP: "/help", ACADEMY: "/academy" } as const;
const NAMESPACE = { HELP: "help", ACADEMY: "academy" } as const;

export async function ArticleIndex({
  section,
  searchParams,
}: {
  section: Section;
  searchParams: Promise<{ topic?: string | string[]; q?: string | string[] }>;
}) {
  const t = await getTranslations(NAMESPACE[section]);
  const p = await searchParams;
  const q = typeof p.q === "string" ? p.q.slice(0, 100) : "";
  const topic = TOPICS[section].find((x) => x === p.topic) ?? null;
  const rows = await articles(services().pool, section, { topic, q });
  const href = (x: string | null) => {
    const s = new URLSearchParams({ ...(x && { topic: x }), ...(q && { q }) }).toString();
    return `${BASE[section]}${s ? `?${s}` : ""}`;
  };
  const byTopic = TOPICS[section]
    .map((x) => [x, rows.filter((r) => r.topic === x)] as const)
    .filter(([, list]) => list.length > 0);
  return (
    <PublicPage wide>
      <div className="mx-auto grid max-w-4xl gap-8 px-5 py-10">
        <header className="grid gap-3">
          <h1>{t("title")}</h1>
          <p className="max-w-2xl text-lg">{t("intro")}</p>
        </header>
        <search>
          <form method="get" action={BASE[section]} className="flex max-w-xl flex-wrap items-end gap-3">
            {topic && <input type="hidden" name="topic" value={topic} />}
            <div className="grid min-w-0 flex-1 gap-1">
              <label htmlFor="q" className="font-medium">
                {t("search")}
              </label>
              <input id="q" name="q" type="search" defaultValue={q} maxLength={100} className="field" />
            </div>
            <button type="submit" className="btn">
              {t("searchSubmit")}
            </button>
          </form>
        </search>
        <nav aria-label={t("topics")} className="flex flex-wrap gap-x-5">
          {[null, ...TOPICS[section]].map((x) => (
            <Link
              key={x ?? "all"}
              href={href(x)}
              aria-current={x === topic ? "true" : undefined}
              className="inline-flex min-h-11 items-center aria-[current]:font-semibold aria-[current]:text-cobalt"
            >
              {x ? t(`topic.${x}` as "topic.SECURITY") : t("all")}
            </Link>
          ))}
        </nav>
        {(q || topic) && (
          <p role="status" className="text-muted">
            {t("results", { count: rows.length })}
          </p>
        )}
        {rows.length === 0 && !q && !topic && <p className="text-muted">{t("empty")}</p>}
        {byTopic.map(([x, list]) => (
          <section key={x} className="grid gap-3" aria-labelledby={`topic-${x}`}>
            <h2 id={`topic-${x}`}>{t(`topic.${x}` as "topic.SECURITY")}</h2>
            <ul className="grid gap-4 md:grid-cols-2">
              {list.map((a) => (
                <li key={a.id} className="grid content-start gap-1 border-t border-line pt-3">
                  <Link href={`${BASE[section]}/${a.slug}`} className="link font-semibold">
                    {a.title}
                  </Link>
                  <p className="text-muted">{a.summary}</p>
                </li>
              ))}
            </ul>
          </section>
        ))}
        {section === "HELP" && (
          <section className="grid max-w-xl gap-2 border-t border-line pt-6">
            <h2>{t("contact")}</h2>
            <p>{t("contactBody")}</p>
            <p>
              <Link href="/app/support" className="link">
                {t("contactLink")}
              </Link>
            </p>
          </section>
        )}
      </div>
    </PublicPage>
  );
}

export async function ArticleView({ section, slug }: { section: Section; slug: string }) {
  const a = await article(services().pool, section, slug);
  if (!a) notFound();
  const t = await getTranslations(NAMESPACE[section]);
  const locale = await getLocale();
  return (
    <PublicPage wide>
      <article className="mx-auto grid max-w-2xl gap-5 px-5 py-10">
        <p>
          <Link href={`${BASE[section]}?topic=${a.topic}`} className="link">
            {t(`topic.${a.topic}` as "topic.SECURITY")}
          </Link>
        </p>
        <h1>{a.title}</h1>
        <p className="text-lg text-muted">{a.summary}</p>
        <div className="grid gap-4">
          {blocks(a.body).map((b, i) =>
            b.kind === "heading" ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: blocks have no identity of their own and never move
              <h2 key={i} className="mt-2 text-xl">
                {b.text}
              </h2>
            ) : b.kind === "list" ? (
              // biome-ignore lint/suspicious/noArrayIndexKey: as above
              <ul key={i} className="grid list-disc gap-1 ps-6">
                {b.items.map((item, j) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: as above
                  <li key={j}>{item}</li>
                ))}
              </ul>
            ) : (
              // biome-ignore lint/suspicious/noArrayIndexKey: as above
              <p key={i}>{b.text}</p>
            ),
          )}
        </div>
        <p className="text-sm text-muted">
          {t("published", {
            date: new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "UTC" }).format(a.published_at),
          })}
        </p>
        {section === "ACADEMY" && <p className="text-sm text-muted">{t("notAdvice")}</p>}
        <p>
          <Link href={BASE[section]} className="link">
            {t("back")}
          </Link>
        </p>
      </article>
    </PublicPage>
  );
}
