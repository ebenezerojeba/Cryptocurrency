import "server-only";

/**
 * Live chat is a provider's own hosted page, opened in a new tab. Nothing from the provider runs inside this site,
 * and nothing about the customer is sent to it. Unset, or not https, means there is no chat.
 */
export function chatUrl(): string | null {
  const v = process.env.CHAT_URL;
  if (!v) return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
}
