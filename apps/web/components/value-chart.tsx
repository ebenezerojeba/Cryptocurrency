"use client";

import { type KeyboardEvent, type PointerEvent, useState } from "react";

interface Point {
  day: string;
  usd: number;
}
const W = 640;
const H = 220;
const PAD = { left: 8, right: 8, top: 12, bottom: 4 };

/** One series over time. The title names it, so there is no legend. Gaps in the record stay gaps in time. */
export function ValueChart({
  points,
  title,
  locale,
  t,
}: {
  points: Point[];
  title: string;
  locale: string;
  t: { table: string; day: string; usd: string };
}) {
  const [active, setActive] = useState<number | null>(null);
  const time = (p: Point) => Date.parse(`${p.day}T00:00:00Z`);
  const first = points[0];
  const last = points.at(-1);
  if (!first || !last || points.length < 2) return null;
  const max = Math.max(...points.map((p) => p.usd)) || 1;
  const span = time(last) - time(first);
  const x = (p: Point) => PAD.left + ((time(p) - time(first)) / span) * (W - PAD.left - PAD.right);
  const y = (p: Point) => PAD.top + (1 - p.usd / max) * (H - PAD.top - PAD.bottom);
  const usd = (n: number) => new Intl.NumberFormat(locale, { style: "currency", currency: "USD" }).format(n);
  const day = (d: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(new Date(`${d}T00:00:00Z`));
  const shown = points[active ?? points.length - 1] ?? last;

  const track = (e: PointerEvent<HTMLElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const at = ((e.clientX - box.left) / box.width) * W;
    setActive(points.reduce((best, p, i) => (Math.abs(x(p) - at) < Math.abs(x(points[best] ?? p) - at) ? i : best), 0));
  };
  const step = (e: KeyboardEvent) => {
    const move = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
    if (!move) return;
    e.preventDefault();
    setActive((i) => Math.min(points.length - 1, Math.max(0, (i ?? points.length - 1) + move)));
  };
  return (
    <figure className="grid gap-2">
      <figcaption className="text-muted">{title}</figcaption>
      <p aria-live="polite">
        <strong>{usd(shown.usd)}</strong> <span className="text-muted">{day(shown.day)}</span>
      </p>
      <div
        className="touch-pan-y"
        role="slider"
        tabIndex={0}
        aria-label={title}
        aria-valuemin={0}
        aria-valuemax={points.length - 1}
        aria-valuenow={active ?? points.length - 1}
        aria-valuetext={`${day(shown.day)}: ${usd(shown.usd)}`}
        onPointerMove={track}
        onPointerLeave={() => setActive(null)}
        onKeyDown={step}
        onBlur={() => setActive(null)}
      >
        <svg viewBox={`0 0 ${W} ${H}`} className="w-full" aria-hidden="true">
          <line x1={PAD.left} x2={W - PAD.right} y1={H - PAD.bottom} y2={H - PAD.bottom} stroke="var(--line)" />
          {active !== null && (
            <line x1={x(shown)} x2={x(shown)} y1={PAD.top} y2={H - PAD.bottom} stroke="var(--muted)" strokeWidth="1" />
          )}
          <path className="chart-line" d={`M${points.map((p) => `${x(p)} ${y(p)}`).join("L")}`} />
          <circle cx={x(shown)} cy={y(shown)} r="5" fill="var(--cobalt)" stroke="var(--sheet)" strokeWidth="2" />
        </svg>
        <div className="flex justify-between text-sm text-muted" aria-hidden="true">
          <span>{day(first.day)}</span>
          <span>{day(last.day)}</span>
        </div>
      </div>
      <details>
        <summary className="cursor-pointer text-muted">{t.table}</summary>
        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard */}
        <section className="table-wrap max-h-64 overflow-y-auto" tabIndex={0} aria-label={t.table}>
          <table>
            <thead>
              <tr>
                <th scope="col">{t.day}</th>
                <th scope="col" className="num">
                  {t.usd}
                </th>
              </tr>
            </thead>
            <tbody>
              {points.map((p) => (
                <tr key={p.day}>
                  <td>{day(p.day)}</td>
                  <td className="num">{usd(p.usd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </details>
    </figure>
  );
}
