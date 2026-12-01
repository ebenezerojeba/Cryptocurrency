import { localPath, readSiteConfig } from "@platform/http";
import { describe, expect, it } from "vitest";
import { clientIp, readConfig } from "../lib/config.ts";
import { money, units } from "../lib/format.ts";

const good = {
  APP_ENV: "production",
  DATABASE_URL_WEB: "postgresql://x",
  FIELD_ENCRYPTION_KEY_WEB: "a".repeat(64),
  WEB_ORIGIN: "https://example.com",
  TRUSTED_PROXY_HOPS: "1",
};

describe("configuration", () => {
  it("accepts a complete production configuration", () => {
    expect(readConfig(good)).toMatchObject({ secure: true, proxyHops: 1, origin: "https://example.com" });
  });
  for (const [name, value] of [
    ["APP_ENV", undefined],
    ["APP_ENV", "prod"],
    ["DATABASE_URL_WEB", undefined],
    ["FIELD_ENCRYPTION_KEY_WEB", "short"],
    ["WEB_ORIGIN", "http://example.com"],
    ["TRUSTED_PROXY_HOPS", "0"],
    ["TRUSTED_PROXY_HOPS", undefined],
    ["TRUSTED_PROXY_HOPS", "x"],
  ] as const) {
    it(`refuses ${name}=${value} in production`, () => {
      expect(() => readConfig({ ...good, [name]: value })).toThrow();
    });
  }
});

describe("client address", () => {
  it("uses only the part added by trusted proxies", () => {
    expect(clientIp("6.6.6.6, 1.2.3.4", 1)).toBe("1.2.3.4");
    expect(clientIp("6.6.6.6, 1.2.3.4, 10.0.0.1", 2)).toBe("1.2.3.4");
    expect(clientIp("6.6.6.6", 2)).toBe("unknown");
    expect(clientIp("<script>", 1)).toBe("unknown");
    expect(clientIp(null, 1)).toBe("unknown");
    expect(clientIp("2001:db8::1", 1)).toBe("2001:db8::1");
  });
});

describe("amounts", () => {
  it("are exact", () => {
    expect(units("0", 8)).toBe("0");
    expect(units("1", 8)).toBe("0.00000001");
    expect(units("100000000", 8)).toBe("1");
    expect(units("-150000000", 8)).toBe("−1.5");
    expect(units("123456789012345678901234567890", 18)).toBe("123,456,789,012.34567890123456789");
    expect(units("1234567", 0)).toBe("1,234,567");
    expect(money("9007199254740993.25", "USD", "en")).toBe("$9,007,199,254,740,993.25");
  });
});

describe("return paths", () => {
  it("stay on this site", () => {
    expect(localPath("/users/1-a_b")).toBe("/users/1-a_b");
    for (const bad of [
      "//evil.example",
      "https://evil.example",
      "/\\evil.example",
      "/a?b=c",
      "/a#b",
      "",
      null,
      ["/a"],
      "javascript:alert(1)",
      "/%2f/evil",
    ]) {
      expect(localPath(bad), String(bad)).toBe("/");
    }
  });
});
describe("administrator configuration", () => {
  it("uses its own key, origin and database, and no one else's", () => {
    expect(() => readSiteConfig(good, "ADMIN")).toThrow(/FIELD_ENCRYPTION_KEY_ADMIN/);
  });
});
