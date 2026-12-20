import { afterAll, describe, expect, it } from "vitest";
import { LinkedInApiClient, isSameEndpoint } from "../../src/linkedin/api/client.js";

// A stand-in for LinkedIn: a redirect back to the same URL that sets a routing cookie, then the answer once
// the cookie comes back. The login redirect (elsewhere) must still fail.
const seen: string[] = [];
const server = Bun.serve({
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    const cookie = req.headers.get("cookie") ?? "";
    seen.push(`${url.pathname} ${cookie.includes("lidc=routed") ? "with" : "without"}`);
    if (url.pathname === "/login-wall") {
      return new Response(null, { status: 302, headers: { location: "https://www.linkedin.com/uas/login" } });
    }
    if (!cookie.includes("lidc=routed")) {
      return new Response(null, {
        status: 302,
        headers: { location: req.url, "set-cookie": "lidc=routed; Domain=.linkedin.com; Path=/" },
      });
    }
    return Response.json({ ok: true });
  },
});
afterAll(() => server.stop());

describe("a redirect back to the same URL", () => {
  it("keeps LinkedIn's cookie and asks again, as a browser does", async () => {
    const client = new LinkedInApiClient({ account: {} as never });
    const data = await client.request<{ ok: boolean }>({ method: "GET", url: `${server.url}api/graphql?q=1` });
    expect(data).toEqual({ ok: true });
    expect(seen.slice(-2)).toEqual(["/api/graphql without", "/api/graphql with"]);
  });

  it("still treats the login redirect as a signed-out session", async () => {
    const client = new LinkedInApiClient({ account: {} as never });
    await expect(client.request({ method: "GET", url: `${server.url}login-wall` })).rejects.toThrow(/session expired/);
  });

  it("compares host and path only", () => {
    expect(isSameEndpoint("https://www.linkedin.com/voyager/api/x?a=1", "https://www.linkedin.com/voyager/api/x?a=2")).toBe(true);
    expect(isSameEndpoint("https://www.linkedin.com/voyager/api/x", "/voyager/api/x?b")).toBe(true);
    expect(isSameEndpoint("https://www.linkedin.com/voyager/api/x", "https://www.linkedin.com/uas/login")).toBe(false);
    expect(isSameEndpoint("https://www.linkedin.com/voyager/api/x", "")).toBe(false);
  });
});
