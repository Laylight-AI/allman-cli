import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LinkedInApiClient } from "../../src/linkedin/api/client.js";
import { SseClient } from "../../src/linkedin/realtime/sse-client.js";

// LinkedIn's realtime endpoint after a restart: a redirect back to itself carrying a routing cookie, then the
// stream once the cookie comes back.
const seen: string[] = [];
const server = createServer((req, res) => {
  const cookie = req.headers.cookie ?? "";
  seen.push(cookie.includes("lidc=routed") ? "with" : "without");
  if (!cookie.includes("lidc=routed")) {
    res.writeHead(302, { location: "/realtime/connect?rc=1", "set-cookie": "lidc=routed; Domain=.linkedin.com; Path=/" });
    res.end();
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end('data: {"com.linkedin.realtimefrontend.Heartbeat":{}}\n\n');
});
let origin = "";
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

describe("the realtime stream after a restart", () => {
  it("keeps the routing cookie from a redirect to itself and connects", async () => {
    const api = new LinkedInApiClient({ account: {} as never });
    const sse = new SseClient(api, "ME", { origin });
    const events = (sse as unknown as { streamEvents(): AsyncGenerator<unknown> }).streamEvents();
    for await (const _ of events) {
      // Reaching the stream at all is the point; its contents are the parser's business.
    }
    expect(seen).toEqual(["without", "with"]);
  });
});
