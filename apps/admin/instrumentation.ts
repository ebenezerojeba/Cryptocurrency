/** Refuses to start the server with an unsafe configuration, or on a database of another environment. */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { checkEnvironment, readSiteConfig } = await import("@platform/http");
  const { default: pg } = await import("pg");
  const config = readSiteConfig(process.env, "ADMIN");
  const client = new pg.Client({ connectionString: config.databaseUrl });
  await client.connect();
  try {
    await checkEnvironment(client, config.appEnv);
  } finally {
    await client.end();
  }
}
