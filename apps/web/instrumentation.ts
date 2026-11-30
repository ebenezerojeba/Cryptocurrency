/** Refuses to start the server with an unsafe or incomplete configuration. */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") (await import("./lib/config")).readConfig(process.env);
}
