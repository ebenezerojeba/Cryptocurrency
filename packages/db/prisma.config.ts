import { defineConfig } from "prisma/config";

// SQL migrations are the source of truth; schema.prisma is introspected from them.
export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  datasource: { url: process.env.DATABASE_URL_MIGRATE ?? "" },
});
