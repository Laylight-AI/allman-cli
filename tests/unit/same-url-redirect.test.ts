import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LinkedInApiClient, isSameEndpoint } from "../../src/linkedin/api/client.js";

// A stand-in for LinkedIn: a redirect back to the same URL that sets a routing cookie, then the answer once
// the cookie comes back. The login redirect (elsewhere) must still fail.
const seen: string[] = [];
const server = createServer((req, res) => {
  const path = (req.url ?? "").split("?")[0];
  const cookie = req.headers.cookie ?? "";
  seen.push(`${path} ${cookie.includes("lidc=routed") ? "with" : "without"}`);
  if (path === "/login-wall") {
    res.writeHead(302, { location: "https://www.linkedin.com/uas/login" }).end();
  } else if (!cookie.includes("lidc=routed")) {
    res.writeHead(302, { location: req.url ?? "/", "set-cookie": "lidc=routed; Domain=.linkedin.com; Path=/" }).end();
  } else {
    res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  }
});
let base = "";
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
afterAll(() => server.close());

describe("a redirect back to the same URL", () => {
  it("keeps LinkedIn's cookie and asks again, as a browser does", async () => {
    const client = new LinkedInApiClient({ account: {} as never });
    const data = await client.request<{ ok: boolean }>({ method: "GET", url: `${base}api/graphql?q=1` });
    expect(data).toEqual({ ok: true });
    expect(seen.slice(-2)).toEqual(["/api/graphql without", "/api/graphql with"]);
  });

  it("still treats the login redirect as a signed-out session", async () => {
    const client = new LinkedInApiClient({ account: {} as never });
    await expect(client.request({ method: "GET", url: `${base}login-wall` })).rejects.toThrow(/session expired/);
  });

  it("compares host and path only", () => {
    expect(isSameEndpoint("https://www.linkedin.com/voyager/api/x?a=1", "https://www.linkedin.com/voyager/api/x?a=2")).toBe(true);
    expect(isSameEndpoint("https://www.linkedin.com/voyager/api/x", "/voyager/api/x?b")).toBe(true);
    expect(isSameEndpoint("https://www.linkedin.com/voyager/api/x", "https://www.linkedin.com/uas/login")).toBe(false);
    expect(isSameEndpoint("https://www.linkedin.com/voyager/api/x", "")).toBe(false);
  });
});
