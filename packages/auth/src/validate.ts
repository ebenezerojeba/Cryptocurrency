import { parsePhoneNumberFromString } from "libphonenumber-js";
import { AuthError } from "./errors.ts";

export interface Registration {
  email: string;
  password: string;
  firstName: string;
  lastName: string;
  dateOfBirth: string; // YYYY-MM-DD
  phone: string; // international format
  country: string; // ISO 3166-1 alpha-2 country of residence
  timeZone: string;
  acceptedDocumentIds: string[];
  /** From a referral link. Unknown codes are ignored. */
  referralCode?: string | undefined;
}

export const FIAT = ["USD", "EUR", "GBP", "NGN"] as const;
export const LOCALES = ["en"] as const;

const bad = (field: string): never => {
  throw new AuthError("INVALID_INPUT", field);
};

export function email(value: string): string {
  const v = value.trim().toLowerCase();
  return v.length <= 254 && /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(v) ? v : bad("email");
}

export function password(value: string, personal: string[] = []): string {
  const lower = value.toLowerCase();
  if (value.length < 12 || value.length > 128) return bad("password");
  if (new Set(lower).size < 5) return bad("password");
  if (personal.some((p) => p.length >= 4 && lower.includes(p.toLowerCase()))) return bad("password");
  return value;
}

export function personName(value: string, field: string): string {
  const v = value.trim().normalize("NFC");
  // Angle brackets, control and bidirectional override characters have no place in a name.
  return v.length >= 1 && v.length <= 100 && !/[<>\p{Cc}‪-‮⁦-⁩]/u.test(v) ? v : bad(field);
}

export function phone(value: string): string {
  const p = value.startsWith("+") ? parsePhoneNumberFromString(value) : undefined;
  return p?.isValid() ? p.number : bad("phone");
}

export function timeZone(value: string): string {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return value;
  } catch {
    return bad("timeZone");
  }
}

export function birthDate(v: string, now: Date): { date: string; age: number } {
  const d = new Date(`${v}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) {
    return bad("dateOfBirth");
  }
  const beforeBirthday = now.toISOString().slice(5, 10) < v.slice(5);
  const age = now.getUTCFullYear() - d.getUTCFullYear() - (beforeBirthday ? 1 : 0);
  return age >= 0 && age <= 130 ? { date: v, age } : bad("dateOfBirth");
}

export const oneOf = <T extends string>(options: readonly T[], v: string, field: string): T =>
  options.find((o) => o === v) ?? bad(field);
