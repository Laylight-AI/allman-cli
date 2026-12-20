import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApiClient } from "../../src/linkedin/api/client.js";
import { readBrowserIdentity } from "../../src/linkedin/auth/cdp-login.js";

const CHROME = {
  userAgent:
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
  secChUa: '"Chromium";v="141", "Google Chrome";v="141"',
  secChUaPlatform: '"Linux"',
  secChUaMobile: "?0",
};

describe("readBrowserIdentity", () => {
  it("reads the signed-in tab's identity", async () => {
    const cdp = { send: async () => ({ result: { value: JSON.stringify(CHROME) } }) };
    expect(await readBrowserIdentity(cdp, "s1")).toEqual(CHROME);
  });

  it("falls back to the browser's version when the page can't be read", async () => {
    const cdp = {
      send: async (method: string) => {
        if (method === "Runtime.evaluate") throw new Error("no page");
        return { userAgent: CHROME.userAgent };
      },
    };
    expect(await readBrowserIdentity(cdp, "s1")).toEqual({ userAgent: CHROME.userAgent });
  });
});

describe("API calls present the signed-in browser", () => {
  let url = "";
  let seen: Record<string, string | string[] | undefined> = {};
  const server = createServer((req, res) => {
    seen = req.headers;
    res.setHeader("content-type", "application/json");
    res.end("{}");
  });
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/voyager/api/me`;
  });
  afterAll(() => server.close());

  const account = {
    urn: null,
    profileSlug: null,
    name: null,
    headline: null,
    profileUrl: null,
    imageUrl: null,
    userType: null,
    networkSize: null,
    status: "authenticated" as const,
    cookieJar: null,
    cookiesUpdatedAt: null,
    lastSyncAt: null,
  };

  it("sends the saved browser's user agent and client hints", async () => {
    const client = buildApiClient(account, async () => {}, undefined, undefined, undefined, CHROME);
    await client.request({ method: "GET", url });
    expect(seen["user-agent"]).toBe(CHROME.userAgent);
    expect(seen["sec-ch-ua"]).toBe(CHROME.secChUa);
    expect(seen["sec-ch-ua-platform"]).toBe('"Linux"');
  });

  it("keeps allman's default without one", async () => {
    const client = buildApiClient(account, async () => {});
    await client.request({ method: "GET", url });
    expect(seen["user-agent"]).toContain("Macintosh");
  });
});
