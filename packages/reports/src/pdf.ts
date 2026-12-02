// A small PDF writer: text and tables on A4, in the fonts every PDF reader already has.

const W = 595;
const H = 842;
const MARGIN = 48;
const BOTTOM = 70;
// Widths of Helvetica, characters 32 to 126, in thousandths of the font size.
const WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833,
  722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556,
  556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334,
  260, 334, 584,
];

/** The text, if the built-in fonts can show every character of it. Otherwise null: never a wrong name. */
export function printable(text: string): string | null {
  const t = text.normalize("NFC");
  return /^[\x20-\x7e\xa1-\xff]*$/.test(t) ? t : null;
}
const safe = (text: string) => text.normalize("NFC").replace(/[^\x20-\x7e\xa1-\xff]/g, "?");
const charWidth = (c: string) => WIDTHS[(c.normalize("NFD").codePointAt(0) ?? 63) - 32] ?? 1000;
export const textWidth = (t: string, size: number): number =>
  ([...t].reduce((sum, c) => sum + charWidth(c), 0) * size) / 1000;

/** Breaks between words, and inside a word only when it is longer than the line. */
export function wrap(text: string, size: number, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of safe(text).split(" ")) {
    const next = line ? `${line} ${word}` : word;
    if (textWidth(next, size) <= width) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    line = "";
    for (const c of word) {
      if (line && textWidth(line + c, size) > width) {
        lines.push(line);
        line = "";
      }
      line += c;
    }
  }
  return [...lines, line];
}

export interface Column {
  title: string;
  width: number;
  right?: boolean;
}

export class Pdf {
  #pages: string[][] = [];
  #y = 0;
  readonly #footer: string;
  readonly #title: string;
  constructor(title: string, footer: string) {
    this.#title = safe(title);
    this.#footer = safe(footer);
    this.#newPage();
  }
  #newPage(): void {
    this.#pages.push([]);
    this.#y = H - MARGIN;
  }
  #room(height: number): void {
    if (this.#y - height < BOTTOM) this.#newPage();
  }
  #draw(text: string, x: number, y: number, size: number, bold = false, gray = 0): void {
    const escaped = safe(text).replace(/[\\()]/g, "\\$&");
    this.#pages
      .at(-1)
      ?.push(`BT /F${bold ? 2 : 1} ${size} Tf ${gray} g ${x.toFixed(1)} ${y.toFixed(1)} Td (${escaped}) Tj ET`);
  }
  #rule(): void {
    this.#pages.at(-1)?.push(`0.8 G 0.5 w ${MARGIN} ${this.#y.toFixed(1)} m ${W - MARGIN} ${this.#y.toFixed(1)} l S`);
  }
  text(text: string, { size = 10, bold = false, gray = 0 } = {}): this {
    // Bold letters are a little wider than the widths above.
    for (const line of wrap(text, size, (W - 2 * MARGIN) * (bold ? 0.92 : 1))) {
      this.#room(size * 1.45);
      this.#y -= size * 1.45;
      this.#draw(line, MARGIN, this.#y, size, bold, gray);
    }
    return this;
  }
  heading(text: string, size = 13): this {
    this.#room(size * 4);
    this.#y -= size;
    return this.text(text, { size, bold: true }).space(4);
  }
  space(height: number): this {
    this.#y -= height;
    return this;
  }
  pairs(rows: readonly (readonly [string, string])[]): this {
    for (const [k, v] of rows) {
      const lines = wrap(v, 10, W - 2 * MARGIN - 150);
      this.#room(lines.length * 14);
      lines.forEach((line, i) => {
        this.#y -= 14;
        if (i === 0) this.#draw(k, MARGIN, this.#y, 10, false, 0.35);
        this.#draw(line, MARGIN + 150, this.#y, 10);
      });
    }
    return this.space(6);
  }
  table(columns: readonly Column[], rows: readonly (readonly string[])[]): this {
    const size = 8;
    const line = 11;
    const at = (i: number) => MARGIN + columns.slice(0, i).reduce((s, c) => s + c.width, 0);
    const put = (cells: readonly string[], bold: boolean, gray: number) => {
      const wrapped = columns.map((c, i) => wrap(cells[i] ?? "", size, (c.width - 8) * (bold ? 0.92 : 1)));
      const height = Math.max(...wrapped.map((w) => w.length)) * line + 5;
      const draw = () => {
        wrapped.forEach((lines, i) => {
          const c = columns[i] as Column;
          lines.forEach((t, n) => {
            const x = c.right ? at(i) + c.width - 4 - textWidth(t, size) * (bold ? 1.07 : 1) : at(i);
            this.#draw(t, x, this.#y - (n + 1) * line, size, bold, gray);
          });
        });
        this.#y -= height;
        this.#rule();
      };
      return { height, draw };
    };
    const header = () =>
      put(
        columns.map((c) => c.title),
        true,
        0.35,
      );
    const first = header();
    this.#room(first.height * 3);
    first.draw();
    for (const r of rows) {
      const row = put(r, false, 0);
      if (this.#y - row.height < BOTTOM) {
        this.#newPage();
        header().draw();
      }
      row.draw();
    }
    return this.space(8);
  }
  get pages(): number {
    return this.#pages.length;
  }
  render(): Buffer {
    const total = this.#pages.length;
    this.#pages.forEach((p, i) => {
      const n = `Page ${i + 1} of ${total}`;
      p.push(`BT /F1 8 Tf 0.35 g ${MARGIN} 40 Td (${this.#footer.replace(/[\\()]/g, "\\$&")}) Tj ET`);
      p.push(`BT /F1 8 Tf 0.35 g ${(W - MARGIN - textWidth(n, 8)).toFixed(1)} 40 Td (${n}) Tj ET`);
    });
    const objects: string[] = [
      "<< /Type /Catalog /Pages 2 0 R /Lang (en) /ViewerPreferences << /DisplayDocTitle true >> >>",
      `<< /Type /Pages /Count ${total} /Kids [${this.#pages.map((_, i) => `${6 + i * 2} 0 R`).join(" ")}] >>`,
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
      `<< /Title (${this.#title.replace(/[\\()]/g, "\\$&")}) >>`,
    ];
    this.#pages.forEach((p, i) => {
      const body = p.join("\n");
      objects.push(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${7 + i * 2} 0 R >>`,
        `<< /Length ${Buffer.byteLength(body, "latin1")} >>\nstream\n${body}\nendstream`,
      );
    });
    let out = "%PDF-1.4\n";
    const offsets = objects.map((o, i) => {
      const at = out.length; // every character is one byte in latin1
      out += `${i + 1} 0 obj\n${o}\nendobj\n`;
      return at;
    });
    const xref = out.length;
    out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const o of offsets) out += `${String(o).padStart(10, "0")} 00000 n \n`;
    out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(out, "latin1");
  }
}
