import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTransport } from "nodemailer";
import type pg from "pg";

export interface Mail {
  id: string;
  to: string;
  subject: string;
  body: string;
}
export type Send = (mail: Mail) => Promise<void>;

/** Development only: writes each message to a file instead of sending it. */
export function captureToFolder(folder: string, appEnv: string | undefined): Send {
  if (appEnv !== "development") throw new Error("Mail capture is allowed only when APP_ENV=development");
  mkdirSync(folder, { recursive: true });
  return async (m) => writeFileSync(join(folder, `${m.id}.txt`), `To: ${m.to}\nSubject: ${m.subject}\n\n${m.body}\n`);
}

export function smtp(url: string, from: string): Send {
  const transport = createTransport(url);
  return async (m) => {
    await transport.sendMail({ from, to: m.to, subject: m.subject, text: m.body });
  };
}

/**
 * Sends queued mail and erases each body once sent, since bodies can hold one-time links.
 * Delivery is at-least-once: a crash between sending and committing repeats the message.
 */
export async function deliverPending(
  pool: pg.Pool,
  send: Send,
  now = new Date(),
): Promise<{ sent: number; failed: number }> {
  const result = { sent: 0, failed: 0 };
  for (;;) {
    const c = await pool.connect();
    try {
      await c.query("begin");
      const { rows } = await c.query(
        `select id, recipient, subject, body, attempts from email_outbox
         where sent_at is null and failed_at is null and next_attempt_at <= $1
         order by created_at limit 1 for update skip locked`,
        [now],
      );
      const m = rows[0];
      if (!m) {
        await c.query("commit");
        return result;
      }
      try {
        await send({ id: m.id, to: m.recipient, subject: m.subject, body: m.body });
        await c.query("update email_outbox set sent_at = $2, body = '', attempts = attempts + 1 where id = $1", [
          m.id,
          now,
        ]);
        result.sent++;
      } catch (e) {
        const gaveUp = m.attempts + 1 >= 8;
        await c.query(
          `update email_outbox set attempts = attempts + 1, last_error = $2, next_attempt_at = $3,
             failed_at = $4, body = case when $5 then '' else body end where id = $1`,
          [
            m.id,
            String(e).slice(0, 500),
            new Date(now.getTime() + 30_000 * 2 ** m.attempts),
            gaveUp ? now : null,
            gaveUp,
          ],
        );
        result.failed++;
      }
      await c.query("commit");
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }
}
