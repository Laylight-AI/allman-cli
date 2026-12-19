import { describe, expect, test } from "vitest";
import { AxiosHeaders, type InternalAxiosRequestConfig } from "axios";
import { curlArgs, curlEnabled, headEnd, parseHead } from "../../src/linkedin/api/curl-adapter.js";

const PROXIED =
  "HTTP/1.1 200 Connection established\r\n\r\n" +
  "HTTP/2 200\r\ncontent-type: application/json\r\nset-cookie: lidc=a; Path=/\r\nset-cookie: bcookie=b\r\n\r\n" +
  '{"ok":true}';

function config(extra: Partial<InternalAxiosRequestConfig> = {}): InternalAxiosRequestConfig {
  return {
    url: "https://www.linkedin.com/voyager/api/me",
    method: "get",
    headers: AxiosHeaders.from({ "csrf-token": "ajax:1", "user-agent": "Mozilla/5.0 Chrome/120" }),
    ...extra,
  } as InternalAxiosRequestConfig;
}

describe("curl-impersonate adapter", () => {
  test("is off unless asked for", () => {
    expect(curlEnabled({})).toBe(false);
    expect(curlEnabled({ ALLMAN_HTTP: "curl-impersonate" })).toBe(true);
  });

  test("skips a proxy tunnel's head and keeps each set-cookie", () => {
    const end = headEnd(PROXIED);
    expect(PROXIED.slice(end)).toBe('{"ok":true}');
    const head = parseHead(PROXIED.slice(0, end));
    expect(head.status).toBe(200);
    expect(head.headers["content-type"]).toBe("application/json");
    expect(head.headers["set-cookie"]).toEqual(["lidc=a; Path=/", "bcookie=b"]);
  });

  test("waits until the real response's head has arrived", () => {
    expect(headEnd("HTTP/1.1 200 Connection established\r\n\r\nHTTP/2 200\r\ncontent-")).toBe(-1);
  });

  test("sends method, headers, body and proxy; leaves the user-agent to the Chrome it imitates", () => {
    const { args, body } = curlArgs(
      config({ method: "post", data: '{"a":1}', params: { action: "x" } }),
      { host: "isp.example.com", port: 10001, username: "u", password: "p:w" }
    );
    expect(args).toContain("POST");
    expect(args[args.indexOf("-x") + 1]).toBe("http://u:p%3Aw@isp.example.com:10001");
    expect(args).toContain("csrf-token: ajax:1");
    expect(args.some((a) => a.toLowerCase().startsWith("user-agent"))).toBe(false);
    expect(args[args.length - 1]).toBe("https://www.linkedin.com/voyager/api/me?action=x");
    expect(body?.toString()).toBe('{"a":1}');
  });

  test("follows redirects as axios would, unless told not to", () => {
    expect(curlArgs(config(), undefined).args).toContain("-L");
    const strict = curlArgs(config({ maxRedirects: 0 }), undefined).args;
    expect(strict).not.toContain("-L");
  });

  test("calls LinkedIn the way its own page's fetch() does, not as an address-bar visit", () => {
    const { args } = curlArgs(config({ method: "post", data: "x" }), undefined);
    for (const h of ["Sec-Fetch-Mode: cors", "Sec-Fetch-Site: same-origin", "Sec-Fetch-Dest: empty", "Sec-Fetch-User:",
      "Upgrade-Insecure-Requests:", "Origin: https://www.linkedin.com"]) {
      expect(args).toContain(h);
    }
    expect(curlArgs(config(), undefined).args).not.toContain("Origin: https://www.linkedin.com");
  });

  test("streams without a time limit", () => {
    const { args } = curlArgs(config({ responseType: "stream", timeout: 5000 }), undefined);
    expect(args).toContain("-N");
    expect(args).not.toContain("--max-time");
    expect(args).not.toContain("-x");
  });
});
