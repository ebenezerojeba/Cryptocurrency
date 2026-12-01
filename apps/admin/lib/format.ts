/** Exact decimal text from smallest units. Never passes through a floating-point number. */
export function units(amount: string, decimals: number): string {
  const negative = amount.startsWith("-");
  const digits = amount.replace("-", "").padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals).replace(/\B(?=(\d{3})+$)/g, ",");
  const fraction = decimals ? digits.slice(-decimals).replace(/0+$/, "") : "";
  return `${negative ? "−" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

/** Exact conversion from decimal text to smallest units. Null when it is not a plain amount or has too many decimals. */
export function toUnits(text: string, decimals: number): string | null {
  const m = /^(\d{1,60})(?:\.(\d+))?$/.exec(text.trim());
  const fraction = m?.[2] ?? "";
  if (!m || fraction.length > decimals) return null;
  return BigInt((m[1] ?? "") + fraction.padEnd(decimals, "0")).toString();
}
