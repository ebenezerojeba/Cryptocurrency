import { TOPICS } from "@platform/support";
import { DRAFTS } from "@platform/support/drafts";
import { ActionForm } from "@platform/ui/forms";
import { AdminPage, Area, Field, Panel, Select, when, words } from "@/components/ui";
import { requestArticle, retractArticle } from "@/lib/actions";
import { requireAdmin, services } from "@/lib/session";

const SECTION = { HELP: "Help centre", ACADEMY: "Academy" } as const;
const PLACES = (["HELP", "ACADEMY"] as const).flatMap((s) =>
  TOPICS[s].map((t) => [`${s}/${t}`, `${SECTION[s]}: ${words(t)}`] as const),
);

export default async function Content() {
  const me = await requireAdmin("content.manage");
  const rows = await services().admin.articles(me.token);
  const live = rows.filter((a) => !a.superseded_at && !a.retracted_at);
  const waiting = DRAFTS.filter((d) => !rows.some((a) => a.section === d.section && a.slug === d.slug));
  return (
    <AdminPage title="Help centre and academy">
      <p className="max-w-2xl">
        Articles are public. Someone else must approve each one before it appears, and a new version of an article
        replaces the old one when it is approved. Write plainly: a line starting with &quot;## &quot; is a heading, a
        line starting with &quot;- &quot; is a list item, and a blank line starts a new paragraph. Links and formatting
        are not shown.
      </p>

      {waiting.length > 0 && (
        <section className="grid max-w-3xl gap-3">
          <h2>Drafts</h2>
          <p>
            Written with the platform and never published. Check each against how the service works today before you
            request it.
          </p>
          {waiting.map((d) => (
            <article key={`${d.section}/${d.slug}`} className="sheet grid gap-2" data-testid="draft">
              <h3 className="font-semibold">{d.title}</h3>
              <p className="text-muted">
                {SECTION[d.section]}, {words(d.topic)}. {d.summary}
              </p>
              <details>
                <summary className="flex min-h-11 cursor-pointer items-center">Read the text</summary>
                <p className="whitespace-pre-wrap wrap-anywhere">{d.body}</p>
              </details>
              <Panel title="Request publication">
                <ActionForm action={requestArticle} submit="Request approval">
                  <input type="hidden" name="place" value={`${d.section}/${d.topic}`} />
                  {(["slug", "title", "summary", "body"] as const).map((k) => (
                    <input key={k} type="hidden" name={k} value={d[k]} />
                  ))}
                  <Area label="Reason" name="reason" id={`reason-${d.slug}`} />
                </ActionForm>
              </Panel>
            </article>
          ))}
        </section>
      )}

      <section className="grid max-w-xl gap-3">
        <h2>Request an article, or a new version</h2>
        <p>Use the address of a published article to replace it.</p>
        <ActionForm action={requestArticle} submit="Request approval">
          <Select label="Where" name="place" options={PLACES} />
          <Field label="Address" name="slug" hint="Lower-case words joined by hyphens, such as how-withdrawals-work." />
          <Field label="Title" name="title" minLength={5} maxLength={120} />
          <Field label="Summary" name="summary" minLength={10} maxLength={300} />
          <Area label="Text" name="body" rows={14} />
          <Area label="Reason" name="reason" />
        </ActionForm>
      </section>

      <section className="grid gap-3">
        <h2>Published</h2>
        {live.length === 0 && <p>Nothing published yet.</p>}
        {live.map((a) => (
          <article key={a.id} className="sheet grid max-w-3xl gap-2" data-testid="article">
            <h3 className="font-semibold wrap-anywhere">{a.title}</h3>
            <p className="text-muted">
              {SECTION[a.section as keyof typeof SECTION]}, {words(a.topic)}, at /{a.section.toLowerCase()}/{a.slug}.
              Published {when(a.published_at)}.
            </p>
            <Panel title="Take back">
              <p>It disappears from the site at once. It can be published again later, with a new approval.</p>
              <ActionForm action={retractArticle} submit="Take back" quiet>
                <input type="hidden" name="id" value={a.id} />
                <Area label="Reason" name="reason" id={`r-${a.id}`} />
              </ActionForm>
            </Panel>
          </article>
        ))}
      </section>

      {rows.length > live.length && (
        <section className="grid gap-3">
          <h2>Earlier versions and withdrawn articles</h2>
          <ul className="grid max-w-3xl gap-1">
            {rows
              .filter((a) => a.superseded_at || a.retracted_at)
              .map((a) => (
                <li key={a.id} className="wrap-anywhere">
                  {a.title} (/{a.section.toLowerCase()}/{a.slug}), published {when(a.published_at)}.{" "}
                  {a.retracted_at
                    ? `Taken back ${when(a.retracted_at)} by ${a.retracted_by_email}.`
                    : `Replaced ${when(a.superseded_at)}.`}
                </li>
              ))}
          </ul>
        </section>
      )}
    </AdminPage>
  );
}
