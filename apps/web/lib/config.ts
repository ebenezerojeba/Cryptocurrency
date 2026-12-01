import { readSiteConfig, type SiteConfig } from "@platform/http";

export { clientIp } from "@platform/http";
export type Config = SiteConfig;
export const readConfig = (env: Record<string, string | undefined>): Config => readSiteConfig(env, "WEB");
