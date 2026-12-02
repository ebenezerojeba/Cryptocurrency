import { hashToken } from "@platform/auth/crypto";
import type pg from "pg";

// ---------- tickets: the customer's side ----------

export const CATEGORIES = ["ACCOUNT", "IDENTITY", "DEPOSIT", "WITHDRAWAL", "SECURITY", "DOCUMENTS", "OTHER"] as const;
export type Category = (typeof CATEGORIES)[number];

export type SupportErrorCode = "UNAUTHENTICATED" | "NOT_FOUND" | "INVALID_INPUT" | "TOO_MANY_TICKETS" | "TICKET_CLOSED";
export class SupportError extends Error {
  readonly code: SupportErrorCode;
  readonly field: string | undefined;
  constructor(code: SupportErrorCode, field?: string) {
    super(field ? `${code}: ${field}` : code);
    this.code = code;
    this.field = field;
  }
}
const CODES = /^(UNAUTHENTICATED|NOT_FOUND|INVALID_INPUT|TOO_MANY_TICKETS|TICKET_CLOSED)\b/;
function translate(e: unknown): unknown {
  const { message = "", code = "" } = e as { message?: string; code?: string };
  const known = CODES.exec(message);
  if (known) return new SupportError(known[1] as SupportErrorCode);
  if (/^2[23]/.test(code)) return new SupportError("INVALID_INPUT");
  return e;
}
async function run<T>(pool: pg.Pool, text: string, params: unknown[]): Promise<T[]> {
  try {
    return (await pool.query(text, params)).rows;
  } catch (e) {
    throw translate(e);
  }
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this rejects
const CONTROL = /[\u0000-\u001f\u007f]/;
// Tabs and line breaks are allowed in a message.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this rejects
const LINE_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
function checkSubject(subject: string): string {
  const s = subject.trim();
  if (s.length < 5 || s.length > 120 || CONTROL.test(s)) throw new SupportError("INVALID_INPUT", "subject");
  return s;
}
export function checkMessage(body: string): string {
  const b = body.replace(/\r\n?/g, "\n").trim();
  if (b.length < 2 || b.length > 5000 || LINE_CONTROL.test(b)) throw new SupportError("INVALID_INPUT", "message");
  return b;
}

export interface Ticket {
  id: string;
  number: string;
  category: Category;
  subject: string;
  status: "OPEN" | "ANSWERED" | "CLOSED";
  created_at: Date;
  updated_at: Date;
  closed_at: Date | null;
  can_reply: boolean;
}
export interface TicketMessage {
  id: string;
  at: Date;
  fromSupport: boolean;
  body: string;
}

export async function openTicket(
  pool: pg.Pool,
  session: string,
  input: { category: string; subject: string; body: string },
): Promise<string> {
  if (!(CATEGORIES as readonly string[]).includes(input.category)) throw new SupportError("INVALID_INPUT", "category");
  const rows = await run<{ id: string }>(pool, "select ticket_open($1, $2, $3, $4) as id", [
    hashToken(session),
    input.category,
    checkSubject(input.subject),
    checkMessage(input.body),
  ]);
  return (rows[0] as { id: string }).id;
}
export const myTickets = (pool: pg.Pool, session: string): Promise<Ticket[]> =>
  run<Ticket>(pool, "select * from tickets_mine($1, null)", [hashToken(session)]);

/** null when it is not this customer's ticket, so nobody can tell whether it exists. */
export async function myTicket(
  pool: pg.Pool,
  session: string,
  id: string,
): Promise<{ ticket: Ticket; messages: TicketMessage[] } | null> {
  if (!UUID.test(id)) return null;
  const [ticket] = await run<Ticket>(pool, "select * from tickets_mine($1, $2)", [hashToken(session), id]);
  if (!ticket) return null;
  const messages = await run<{ id: string; at: Date; from_support: boolean; body: string }>(
    pool,
    "select * from ticket_messages($1, $2)",
    [hashToken(session), id],
  );
  return { ticket, messages: messages.map((m) => ({ id: m.id, at: m.at, fromSupport: m.from_support, body: m.body })) };
}
export async function replyTicket(pool: pg.Pool, session: string, id: string, body: string): Promise<void> {
  if (!UUID.test(id)) throw new SupportError("NOT_FOUND");
  await run(pool, "select ticket_reply($1, $2, $3)", [hashToken(session), id, checkMessage(body)]);
}
export async function closeTicket(pool: pg.Pool, session: string, id: string): Promise<void> {
  if (!UUID.test(id)) throw new SupportError("NOT_FOUND");
  await run(pool, "select ticket_close($1, $2)", [hashToken(session), id]);
}

// ---------- help centre and academy ----------

export const TOPICS = {
  HELP: ["ACCOUNT", "IDENTITY", "DEPOSITS", "WITHDRAWALS", "SECURITY", "DOCUMENTS"],
  ACADEMY: ["BEGINNER", "BITCOIN", "ETHEREUM", "WALLETS", "BLOCKCHAIN", "RISK", "SECURITY"],
} as const;
export type Section = keyof typeof TOPICS;

export interface ArticleSummary {
  id: string;
  topic: string;
  slug: string;
  title: string;
  summary: string;
  published_at: Date;
}
export interface Article extends ArticleSummary {
  section: Section;
  body: string;
}

const like = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
/** Published articles only. A search looks in the title, summary and text. */
export async function articles(
  pool: pg.Pool,
  section: Section,
  options: { topic?: string | null; q?: string | null; locale?: string } = {},
): Promise<ArticleSummary[]> {
  const q = options.q?.trim().slice(0, 100) || null;
  const topic = options.topic && (TOPICS[section] as readonly string[]).includes(options.topic) ? options.topic : null;
  return run<ArticleSummary>(
    pool,
    `select id, topic, slug, title, summary, published_at from published_articles
     where section = $1 and locale = $2 and ($3::text is null or topic = $3)
       and ($4::text is null or title ilike $4 or summary ilike $4 or body ilike $4)
     order by topic, title limit 200`,
    [section, options.locale ?? "en", topic, q && like(q)],
  );
}
export async function article(pool: pg.Pool, section: Section, slug: string, locale = "en"): Promise<Article | null> {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) || slug.length > 80) return null;
  const [a] = await run<Article>(
    pool,
    "select * from published_articles where section = $1 and slug = $2 and locale = $3",
    [section, slug, locale],
  );
  return a ?? null;
}

/**
 * Article text is plain: "## " starts a heading, "- " a list item, and a blank line a new paragraph.
 * Nothing in it becomes HTML or a link, so a published article cannot carry a script or point somewhere false.
 */
export type Block =
  | { kind: "heading"; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; items: string[] };
export function blocks(body: string): Block[] {
  const out: Block[] = [];
  let para: string[] = [];
  let list: string[] = [];
  const flush = () => {
    if (para.length) out.push({ kind: "paragraph", text: para.join(" ") });
    if (list.length) out.push({ kind: "list", items: list });
    para = [];
    list = [];
  };
  for (const raw of body.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line) flush();
    else if (line.startsWith("## ")) {
      flush();
      out.push({ kind: "heading", text: line.slice(3).trim() });
    } else if (line.startsWith("- ")) {
      list.push(line.slice(2).trim());
    } else {
      if (list.length) flush();
      para.push(line);
    }
  }
  flush();
  return out;
}
