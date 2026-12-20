/**
 * Axios adapter that sends requests through curl-impersonate, so LinkedIn sees
 * Chrome's own TLS and HTTP/2 handshake rather than Bun's. Bun's networking does
 * not look like a browser, and LinkedIn can end a session on the very first
 * request that doesn't.
 *
 * Turned on with ALLMAN_HTTP=curl-impersonate; ALLMAN_CURL names the binary
 * (default: curl_chrome154, one of curl-impersonate's Chrome wrappers). It is
 * applied in LinkedInApiClient.transportConfig(), which every LinkedIn call
 * spreads, so the realtime stream goes through it too.
 *
 * Our user-agent header is dropped: the wrapper sends the one that matches the
 * Chrome it imitates, and a different one would contradict the handshake.
 */

import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import axios, {
  AxiosError,
  AxiosHeaders,
  type AxiosAdapter,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from "axios";
import type { ProxyConfig } from "../../store/types.js";
import * as output from "../../utils/output.js";
import { proxyUrl } from "./proxy.js";

export function curlEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.ALLMAN_HTTP ?? "").toLowerCase() === "curl-impersonate";
}

function curlBinary(env: Record<string, string | undefined> = process.env): string {
  return env.ALLMAN_CURL || "curl_chrome154";
}

const HEADER_END = "\r\n\r\n";

/** The curl arguments for one request (exported for tests). */
export function curlArgs(
  config: InternalAxiosRequestConfig,
  proxy: ProxyConfig | undefined
): { args: string[]; body: Buffer | null } {
  const url = axios.getUri(config);
  const method = (config.method ?? "get").toUpperCase();
  const args = ["-sS", "-i", "--compressed", "--noproxy", "", "-X", method];
  if (proxy) args.push("-x", proxyUrl(proxy));
  // As axios: follow redirects unless the caller set maxRedirects 0 (allman does, to spot LinkedIn's login redirect).
  const redirects = config.maxRedirects ?? 5;
  if (redirects > 0) args.push("-L", "--max-redirs", String(redirects));
  const stream = config.responseType === "stream";
  if (stream) args.push("-N");
  else if (config.timeout) args.push("--max-time", String(Math.ceil(config.timeout / 1000)));
  // curl-impersonate's Chrome defaults describe a page typed into the address bar (navigate, site none,
  // upgrade-insecure-requests). LinkedIn's web app calls its API from page scripts on linkedin.com, and an address-bar
  // visit to an API URL with the session's cookies is answered with a redirect or a 401. Send what those calls send.
  args.push(
    "-H", "Sec-Fetch-Dest: empty",
    "-H", "Sec-Fetch-Mode: cors",
    "-H", "Sec-Fetch-Site: same-origin",
    "-H", "Priority: u=1, i",
    "-H", "Sec-Fetch-User:",
    "-H", "Upgrade-Insecure-Requests:",
    "-H", "Cache-Control:",
    "-H", "Referer: https://www.linkedin.com/messaging/"
  );
  if (method !== "GET" && method !== "HEAD") args.push("-H", "Origin: https://www.linkedin.com");
  const headers = AxiosHeaders.from(config.headers as never).toJSON() as Record<string, unknown>;
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || value === null || value === false) continue;
    if (name.toLowerCase() === "user-agent") continue;
    args.push("-H", `${name}: ${String(value)}`);
  }
  let body: Buffer | null = null;
  if (config.data !== undefined && config.data !== null && method !== "GET") {
    body = Buffer.isBuffer(config.data)
      ? config.data
      : Buffer.from(typeof config.data === "string" ? config.data : JSON.stringify(config.data));
    args.push("--data-binary", "@-");
  }
  args.push(url);
  return { args, body };
}

/**
 * Split curl's `-i` output into the final response's status line and headers.
 * A proxy's "200 Connection established" and any 1xx come first and are skipped.
 */
export function parseHead(head: string): {
  status: number;
  statusText: string;
  headers: Record<string, string | string[]>;
} {
  const blocks = head.split(HEADER_END).filter((b) => b.trim());
  const last = blocks[blocks.length - 1] ?? "";
  const [statusLine = "", ...lines] = last.split("\r\n");
  const match = statusLine.match(/^HTTP\/[\d.]+\s+(\d{3})\s*(.*)$/);
  const headers: Record<string, string | string[]> = {};
  for (const line of lines) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const name = line.slice(0, i).trim().toLowerCase();
    const value = line.slice(i + 1).trim();
    if (name === "set-cookie") {
      // As axios gives it: a list, one cookie each (LinkedIn rotates the session's cookies this way).
      headers[name] = [...((headers[name] as string[] | undefined) ?? []), value];
    } else {
      headers[name] = name in headers ? `${headers[name]}, ${value}` : value;
    }
  }
  return { status: match ? Number(match[1]) : 0, statusText: match?.[2] ?? "", headers };
}

/** Where the final response's head ends in curl's output, or -1 while it hasn't arrived yet. */
export function headEnd(buffer: string): number {
  let from = 0;
  for (;;) {
    const end = buffer.indexOf(HEADER_END, from);
    if (end < 0) return -1;
    const block = buffer.slice(from, end);
    // Intermediate heads: a proxy tunnel's 200 (before the real response) and 1xx.
    const intermediate = /^HTTP\/[\d.]+\s+1\d\d/.test(block) || /^HTTP\/[\d.]+\s+200 Connection established/i.test(block);
    if (!intermediate) return end + HEADER_END.length;
    from = end + HEADER_END.length;
  }
}

export function curlAdapter(proxy: ProxyConfig | undefined): AxiosAdapter {
  return (config) =>
    new Promise<AxiosResponse>((resolve, reject) => {
      const { args, body } = curlArgs(config, proxy);
      const child = spawn(curlBinary(), args, { stdio: ["pipe", "pipe", "pipe"] });
      const stream = config.responseType === "stream";
      let head = "";
      let headDone = false;
      const chunks: Buffer[] = [];
      let stderr = "";
      const passthrough = new PassThrough();

      const fail = (message: string, code?: string) =>
        reject(new AxiosError(message, code ?? AxiosError.ERR_NETWORK, config));

      const finish = (
        status: number,
        statusText: string,
        headers: Record<string, string | string[]>,
        data: unknown
      ) => {
        const response: AxiosResponse = {
          data,
          status,
          statusText,
          headers: AxiosHeaders.from(headers),
          config,
          request: { curl: true },
        };
        if (status >= 300) {
          // What LinkedIn refused, and how: a 401, or a redirect (to the login page or elsewhere).
          const where = headers.location ? ` -> ${headers.location}` : "";
          output.debug(`curl: ${(config.method ?? "get").toUpperCase()} ${axios.getUri(config).split("?")[0]} → ${status}${where}`);
        }
        const validate = config.validateStatus;
        if (!validate || validate(status)) resolve(response);
        else
          reject(
            new AxiosError(
              `Request failed with status code ${status}`,
              status >= 500 ? AxiosError.ERR_BAD_RESPONSE : AxiosError.ERR_BAD_REQUEST,
              config,
              response.request,
              response
            )
          );
      };

      config.signal?.addEventListener?.("abort", () => {
        child.kill();
        passthrough.destroy();
      });

      child.stdout.on("data", (chunk: Buffer) => {
        if (headDone) {
          if (stream) passthrough.write(chunk);
          else chunks.push(chunk);
          return;
        }
        head += chunk.toString("latin1");
        const end = headEnd(head);
        if (end < 0) return;
        headDone = true;
        const rest = Buffer.from(head.slice(end), "latin1");
        const parsed = parseHead(head.slice(0, end));
        if (stream) {
          if (rest.length) passthrough.write(rest);
          finish(parsed.status, parsed.statusText, parsed.headers, passthrough);
        } else {
          if (rest.length) chunks.push(rest);
          head = head.slice(0, end);
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on("error", (err) => fail(`curl-impersonate could not start (${curlBinary()}): ${err.message}`));
      child.on("close", (code) => {
        if (stream) {
          passthrough.end();
          if (!headDone) fail(stderr.trim() || `curl-impersonate exited (${code}) before a response`);
          return;
        }
        if (!headDone) {
          fail(stderr.trim() || `curl-impersonate exited (${code}) before a response`, code === 28 ? AxiosError.ECONNABORTED : undefined);
          return;
        }
        const parsed = parseHead(head);
        const raw = Buffer.concat(chunks);
        const binary = config.responseType === "arraybuffer";
        finish(parsed.status, parsed.statusText, parsed.headers, binary ? raw : raw.toString("utf8"));
      });

      if (body) child.stdin.end(body);
      else child.stdin.end();
    });
}
