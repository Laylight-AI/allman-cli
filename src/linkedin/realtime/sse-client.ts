/**
 * LinkedIn real-time SSE (Server-Sent Events) client.
 *
 * Connects to https://www.linkedin.com/realtime/connect?rc=1
 * and streams events as NDJSON to the caller via an async generator.
 *
 * Event topics handled (from mautrix constants.go + allman/api stream-handler.ts):
 *   messagesTopic           — new message
 *   typingIndicatorsTopic   — typing indicator
 *   readReceiptsTopic / messageSeenReceiptsTopic — read receipt
 *   conversationsTopic      — conversation metadata update
 *   messageReactionSummariesTopic — reaction added/removed
 *   ClientConnection        — connection established
 *   Heartbeat               — keep-alive
 *
 * Reconnection: exponential backoff 1s → 2s → 4s → 8s … max 60s.
 * Sends a heartbeat POST every 60s to keep the connection alive.
 *
 * Source: allman/api/src/services/realtime/stream-handler.ts
 *         monorepo/lib/services/.../linkedin-api-services.ts
 */

import { randomBytes, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import axios from "axios";
import * as output from "../../utils/output.js";
import type { LinkedInApiClient } from "../api/client.js";
import { isSameEndpoint } from "../api/client.js";
import { buildCookieHeader, getCsrfToken } from "../api/cookies.js";
import { ProxyError } from "../api/proxy.js";
// Which events LinkedIn should push and in what shape (as LinkedIn's own web client sends them, captured from linkedin.com).
// Without these the stream connects but only ever carries heartbeats.
import queryMap from "./x-li-query-map.json" with { type: "json" };
import recipeMap from "./x-li-recipe-map.json" with { type: "json" };

const NORMALIZED_JSON = "application/vnd.linkedin.normalized+json+2.1";
const X_LI_TRACK = JSON.stringify({
  clientVersion: "1.13.49005",
  mpVersion: "1.13.49005",
  osName: "web",
  timezoneOffset: 0,
  timezone: "Europe/London",
  deviceFormFactor: "DESKTOP",
  mpName: "voyager-web",
  displayDensity: 1,
  displayWidth: 2560,
  displayHeight: 1440,
});

const DEFAULT_ORIGIN = "https://www.linkedin.com";
const SSE_PATH = "/realtime/connect";
const HEARTBEAT_PATH = "/realtime/realtimeFrontendClientConnectivityTracking";
const HEARTBEAT_INTERVAL_MS = 60_000;

// Regex to extract event topic name from the topic string
// e.g. "urn:li-realtime:messagesTopic:..." → "messagesTopic"
const TOPIC_REGEX = /:(\w+Topic):urn:li-realtime/;

// ---------------------------------------------------------------------------
// Event types emitted by the SSE client
// ---------------------------------------------------------------------------

export type SseEventType =
  | "connected"
  | "message.received"
  | "message.sent_echo"
  | "typing"
  | "read_receipt"
  | "reaction"
  | "heartbeat"
  | "raw"; // unrecognised events, forwarded as-is

export interface SseEvent {
  type: SseEventType;
  raw?: unknown;
  // Populated for message.received / message.sent_echo
  messageUrn?: string;
  conversationUrn?: string;
  fromUrn?: string;
  body?: string;
  timestamp?: number;
  originToken?: string;
  reactions?: Array<{ emoji: string; count: number; hasUserReacted: boolean }>;
  // Populated for typing
  durationMs?: number;
  // Populated for connected
  connectionId?: string;
}

// ---------------------------------------------------------------------------
// SSE client
// ---------------------------------------------------------------------------

export interface SseClientOptions {
  /** Max reconnect attempts before giving up (0 = unlimited). Default: 0. */
  maxReconnectAttempts?: number;
  /** Initial backoff in ms. Default: 1000. */
  initialBackoffMs?: number;
  /** Realtime origin. Default: https://www.linkedin.com (overridden in tests). */
  origin?: string;
}

export class SseClient {
  private abortController: AbortController | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private connectionId: string | null = null;
  private senderProfileUrn: string | null = null;
  private mpVersion = "1.13.49005";
  // Our own id for this realtime session: sent on connect and in every heartbeat (LinkedIn's web client does the same).
  private realtimeSessionId: string = randomUUID();
  private pageInstance = `urn:li:page:messaging_index;${randomBytes(16).toString("base64")}`;
  // LinkedIn sends each message on both its personal and broadcast topic: pass each on once.
  private seenMessages = new Set<string>();

  constructor(
    private readonly apiClient: LinkedInApiClient,
    senderProfileId: string,
    private readonly options: SseClientOptions = {}
  ) {
    this.senderProfileUrn = `urn:li:fsd_profile:${senderProfileId}`;
  }

  /**
   * Connect to the SSE stream and yield events.
   * This is an async generator — consume it with `for await (const event of client.connect())`.
   * Reconnects automatically on disconnect until aborted or maxReconnectAttempts reached.
   */
  async *connect(): AsyncGenerator<SseEvent> {
    const maxAttempts = this.options.maxReconnectAttempts ?? 0;
    const initialBackoff = this.options.initialBackoffMs ?? 1000;

    let attempts = 0;

    while (maxAttempts === 0 || attempts < maxAttempts) {
      this.abortController = new AbortController();
      const backoffMs = Math.min(initialBackoff * 2 ** attempts, 60_000);

      if (attempts > 0) {
        output.debug(`SSE reconnecting in ${backoffMs}ms (attempt ${attempts + 1})`);
        await sleep(backoffMs);
      }

      attempts++;

      try {
        for await (const event of this.streamEvents()) {
          yield event;
          // Reset attempt counter on successful events
          attempts = 0;
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        // A proxy failure is a configuration problem the user has to see, not
        // reconnect noise — it goes to stderr at warn level on every attempt.
        if (err instanceof ProxyError) output.warn(msg);
        else output.debug(`SSE stream error: ${msg}`);
        yield {
          type: "raw",
          raw: { error: msg },
        };
      } finally {
        this.stopHeartbeat();
      }
    }

    output.debug(`SSE giving up after ${attempts} reconnect attempts`);
  }

  /** Abort the current connection. */
  abort(): void {
    this.abortController?.abort();
    this.stopHeartbeat();
  }

  private async *streamEvents(attempt = 0): AsyncGenerator<SseEvent> {
    const jar = this.apiClient.getJar();
    const cookieHeader = await buildCookieHeader(jar);
    const csrfToken = (await getCsrfToken(jar)) ?? "";

    output.debug("SSE: connecting to LinkedIn realtime stream");

    const streamUrl = `${this.options.origin ?? DEFAULT_ORIGIN}${SSE_PATH}`;
    const response = await axios({
      method: "GET",
      url: streamUrl,
      params: { rc: "1" },
      headers: {
        accept: "text/event-stream",
        "accept-language": "en-GB,en;q=0.9",
        "x-li-lang": "en_US",
        "x-restli-protocol-version": "2.0.0",
        "x-li-track": X_LI_TRACK,
        "x-li-page-instance": this.pageInstance,
        "x-li-accept": NORMALIZED_JSON,
        "x-li-query-accept": "application/graphql",
        "x-li-query-map": JSON.stringify(queryMap),
        "x-li-recipe-accept": NORMALIZED_JSON,
        "x-li-recipe-map": JSON.stringify(recipeMap),
        "x-li-realtime-session": this.realtimeSessionId,
        priority: "u=1, i",
        "sec-fetch-dest": "empty",
        "sec-fetch-mode": "cors",
        "sec-fetch-site": "same-origin",
        "csrf-token": csrfToken,
        cookie: cookieHeader,
        referer: "https://www.linkedin.com/messaging/",
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        ...this.apiClient.browserHeaders(),
      },
      responseType: "stream",
      timeout: 0, // no timeout for SSE
      maxRedirects: 0,
      validateStatus: () => true,
      ...this.apiClient.transportConfig(streamUrl),
    }).catch((err: unknown) => {
      // Never fall back to a direct connection: surface the proxy by name.
      throw this.apiClient.transportError(err);
    });

    const proxyErr = await this.apiClient.transportStatusError(response.status, streamUrl);
    if (proxyErr) throw proxyErr;

    if (response.status >= 300 && response.status < 400) {
      const location = String(response.headers?.location ?? "");
      output.debug(`SSE: connect → ${response.status} -> ${location.slice(0, 160)}`);
      // As for API calls: a redirect back to the stream hands over cookies (LinkedIn's routing cookies). Keep
      // them and connect again, as the web client does; only another redirect is the login one.
      const raw = response.headers?.["set-cookie"];
      const setCookies = Array.isArray(raw) ? raw : raw ? [String(raw)] : [];
      response.data?.destroy?.();
      if (attempt < 2 && setCookies.length > 0 && isSameEndpoint(streamUrl, location)) {
        await this.apiClient.absorbCookies(setCookies);
        yield* this.streamEvents(attempt + 1);
        return;
      }
    } else if (response.status === 401) {
      output.debug("SSE: connect → 401");
    }

    if (response.status === 401 || response.status === 302) {
      throw new Error("LinkedIn session expired. Run `allman login` to re-authenticate.");
    }

    if (response.status === 400) {
      this.realtimeSessionId = randomUUID();
      throw new Error("realtime connect rejected (HTTP 400); retrying with a new session id");
    }
    output.debug(`SSE: connected (HTTP ${response.status}, session ${this.realtimeSessionId})`);

    const rl = createInterface({
      input: response.data as NodeJS.ReadableStream,
      crlfDelay: Infinity,
    });

    for await (const line of rl) {
      if (!line.startsWith("data:")) continue;
      const jsonStr = line.slice(5).trim();
      if (!jsonStr) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(jsonStr);
      } catch {
        output.debug(`SSE: failed to parse line: ${jsonStr.slice(0, 100)}`);
        continue;
      }

      const event = this.parseEvent(parsed);
      if (event) yield event;
    }
  }

  private parseEvent(data: unknown): SseEvent | null {
    if (!data || typeof data !== "object") return null;
    const d = data as Record<string, unknown>;

    // Connection established: {"com.linkedin.realtimefrontend.ClientConnection": {id, personalTopics, ...}}
    const clientConn = d["com.linkedin.realtimefrontend.ClientConnection"] as
      | Record<string, unknown>
      | undefined;
    if (clientConn) {
      const id = typeof clientConn.id === "string" ? clientConn.id : null;
      if (id) this.connectionId = id;
      this.startHeartbeat(this.connectionId ?? this.realtimeSessionId);
      return { type: "connected", connectionId: this.connectionId ?? "" };
    }

    // Heartbeat: {"com.linkedin.realtimefrontend.Heartbeat": {...}} or empty object
    if (d["com.linkedin.realtimefrontend.Heartbeat"] !== undefined || Object.keys(d).length === 0) {
      return { type: "heartbeat" };
    }

    // Decorated event: {"com.linkedin.realtimefrontend.DecoratedEvent": {topic, payload}}
    const decorated = d["com.linkedin.realtimefrontend.DecoratedEvent"] as
      | Record<string, unknown>
      | undefined;
    if (!decorated) {
      output.debug(`SSE: unknown event shape, top keys: ${Object.keys(d).join(", ")}`);
      return { type: "raw", raw: data };
    }

    const topic = typeof decorated.topic === "string" ? decorated.topic : null;
    if (!topic) return null;

    const topicMatch = topic.match(TOPIC_REGEX);
    const topicName = topicMatch ? topicMatch[1] : null;

    const payload = (decorated.payload ?? decorated) as Record<string, unknown>;

    const decoratedMessage = (
      (payload.data as Record<string, unknown> | undefined)
        ?.doDecorateMessageMessengerRealtimeDecoration as Record<string, unknown> | undefined
    )?.result as Record<string, unknown> | undefined;
    if (decoratedMessage) {
      const event = this.parseDecoratedMessage(decoratedMessage);
      const key = event.messageUrn ? `${event.messageUrn}:${event.body}` : null;
      if (key) {
        if (this.seenMessages.has(key)) return null;
        this.seenMessages.add(key);
        if (this.seenMessages.size > 500)
          this.seenMessages.delete(this.seenMessages.values().next().value as string);
      }
      return event;
    }

    if (topicName === "messagesTopic") {
      return this.parseMessageEvent(payload);
    }

    if (topicName === "typingIndicatorsTopic") {
      return this.parseTypingEvent(payload);
    }

    if (topicName === "readReceiptsTopic" || topicName === "messageSeenReceiptsTopic") {
      return this.parseReadReceiptEvent(payload);
    }

    if (topicName === "messageReactionSummariesTopic") {
      return this.parseReactionEvent(payload);
    }

    // Forward unknown topics as raw events (debug)
    output.debug(`SSE: unhandled topic: ${topicName ?? topic}`);
    return { type: "raw", raw: data };
  }

  private parseMessageEvent(payload: Record<string, unknown>): SseEvent | null {
    // Navigate the nested event content structure
    const event = (payload.event as Record<string, unknown>) ?? payload;
    const eventContent =
      (event.eventContent as Record<string, unknown>) ??
      (event["com.linkedin.voyager.messaging.event.MessageEvent"] as Record<string, unknown>);

    if (!eventContent) {
      output.debug("SSE: message event missing eventContent");
      return null;
    }

    // Body can be nested under the MessageEvent type key, or directly on eventContent
    const messageEvent =
      (eventContent["com.linkedin.voyager.messaging.event.MessageEvent"] as
        | Record<string, unknown>
        | undefined) ?? eventContent;

    const body = (
      (messageEvent.attributedBody as Record<string, unknown> | undefined) ??
      (messageEvent.body as Record<string, unknown> | undefined)
    )?.text as string | undefined;

    const fromMember = (event.from as Record<string, unknown> | undefined)?.[
      "com.linkedin.voyager.messaging.MessagingMember"
    ] as Record<string, unknown> | undefined;

    // fromUrn: normalize fs_miniProfile → fsd_profile
    const rawFromUrn = (fromMember?.miniProfile as Record<string, unknown> | undefined)
      ?.entityUrn as string | undefined;
    const fromUrn = rawFromUrn?.replace("urn:li:fs_miniProfile:", "urn:li:fsd_profile:");

    // Prefer backendUrn (urn:li:messagingMessage:...) over entityUrn (urn:li:fs_event:...)
    // so that the stored URN matches what the messages API returns for dedup.
    const entityUrn = event.entityUrn as string | undefined;
    const backendUrn = event.backendUrn as string | undefined;
    const messageUrn = backendUrn ?? entityUrn;

    // conversationUrn: check event/payload fields first, then extract from entityUrn
    // entityUrn format: urn:li:fs_event:(CONV_BARE_ID,MSG_ID)
    let conversationUrn =
      (event.conversationUrn as string | undefined) ??
      (payload.conversationUrn as string | undefined);

    if (!conversationUrn && entityUrn) {
      const convMatch = entityUrn.match(/urn:li:fs_event:\(([^,]+),/);
      if (convMatch?.[1]) {
        conversationUrn = `urn:li:messagingThread:${convMatch[1]}`;
      }
    }

    const timestamp =
      (event.createdAt as number | undefined) ??
      (event.deliveredAt as number | undefined) ??
      Date.now();

    const originToken = (event.originToken as string | undefined) ?? null;

    // Determine direction: originToken present means it's an echo of our own send
    const isEcho = originToken !== null && originToken !== undefined && originToken !== "";

    return {
      type: isEcho ? "message.sent_echo" : "message.received",
      messageUrn,
      conversationUrn,
      fromUrn,
      body: body ?? "",
      timestamp,
      originToken: originToken ?? undefined,
    };
  }

  /** A message in LinkedIn's current realtime shape (messenger GraphQL decoration). */
  private parseDecoratedMessage(result: Record<string, unknown>): SseEvent {
    const body = (result.body as Record<string, unknown> | undefined)?.text as string | undefined;
    // sender.entityUrn: urn:li:msg_messagingParticipant:urn:li:fsd_profile:ID
    const senderUrn = (result.sender as Record<string, unknown> | undefined)?.entityUrn as
      | string
      | undefined;
    const profileMatch = senderUrn?.match(/urn:li:fsd_profile:[^,)]+/);
    const fromUrn = profileMatch ? profileMatch[0] : senderUrn;
    const conversationUrn =
      (result.backendConversationUrn as string | undefined) ??
      ((result.conversation as Record<string, unknown> | undefined)?.backendUrn as
        | string
        | undefined) ??
      ((result.conversation as Record<string, unknown> | undefined)?.entityUrn as
        | string
        | undefined);
    const messageUrn =
      (result.backendUrn as string | undefined) ?? (result.entityUrn as string | undefined);
    const originToken = (result.originToken as string | undefined) ?? undefined;
    const fromMe = fromUrn !== undefined && fromUrn === this.senderProfileUrn;
    return {
      type: fromMe || originToken ? "message.sent_echo" : "message.received",
      messageUrn,
      conversationUrn,
      fromUrn,
      body: body ?? "",
      timestamp: (result.deliveredAt as number | undefined) ?? Date.now(),
      originToken,
      raw: result,
    };
  }

  private parseTypingEvent(payload: Record<string, unknown>): SseEvent {
    return {
      type: "typing",
      conversationUrn: (payload.conversationUrn as string) ?? undefined,
      fromUrn: (payload.fromEntityUrn as string) ?? undefined,
      durationMs: (payload.durationMs as number) ?? undefined,
      timestamp: Date.now(),
      raw: payload,
    };
  }

  private parseReadReceiptEvent(payload: Record<string, unknown>): SseEvent {
    return {
      type: "read_receipt",
      conversationUrn: (payload.conversationUrn as string) ?? undefined,
      fromUrn: (payload.fromEntityUrn as string) ?? undefined,
      timestamp: (payload.seenAt as number) ?? Date.now(),
      raw: payload,
    };
  }

  private parseReactionEvent(payload: Record<string, unknown>): SseEvent {
    const summaries = payload.reactionSummaries as Array<Record<string, unknown>> | undefined;
    return {
      type: "reaction",
      messageUrn: (payload.entityUrn as string) ?? undefined,
      conversationUrn: (payload.conversationUrn as string) ?? undefined,
      timestamp: Date.now(),
      reactions: (summaries ?? []).map((r) => ({
        emoji: (r.emoji as string) ?? "",
        count: (r.count as number) ?? 0,
        hasUserReacted: (r.hasUserReacted as boolean) ?? false,
      })),
      raw: payload,
    };
  }

  private startHeartbeat(connectionId: string): void {
    this.stopHeartbeat();
    let isFirst = true;
    const beat = async () => {
      try {
        await this.sendHeartbeat(connectionId, isFirst);
        output.debug("SSE: heartbeat sent");
        isFirst = false;
      } catch (err: unknown) {
        output.debug(`SSE: heartbeat failed: ${String(err)}`);
      }
    };
    // The web client beats as soon as it connects, then every minute.
    void beat();
    this.heartbeatTimer = setInterval(beat, HEARTBEAT_INTERVAL_MS);
  }

  /** One keep-alive POST. Uses the account's network path like the stream. */
  private async sendHeartbeat(_connectionId: string, isFirst: boolean): Promise<void> {
    const jar = this.apiClient.getJar();
    const csrfToken = (await getCsrfToken(jar)) ?? "";
    const cookieHeader = await buildCookieHeader(jar);

    const heartbeatUrl = `${this.options.origin ?? DEFAULT_ORIGIN}${HEARTBEAT_PATH}`;
    await axios
      .post(
        heartbeatUrl,
        JSON.stringify({
          isFirstHeartbeat: isFirst,
          isLastHeartbeat: false,
          realtimeSessionId: this.realtimeSessionId,
          mpName: "voyager-web",
          mpVersion: this.mpVersion,
          clientId: "voyager-web",
          actorUrn: this.senderProfileUrn,
          contextUrns: [this.senderProfileUrn],
        }),
        {
          params: { action: "sendHeartbeat" },
          headers: {
            accept: "*/*",
            "csrf-token": csrfToken,
            cookie: cookieHeader,
            "content-type": "text/plain;charset=UTF-8",
            origin: "https://www.linkedin.com",
            referer: "https://www.linkedin.com/messaging/",
            "x-li-page-instance": this.pageInstance,
            "x-li-track": X_LI_TRACK,
            "x-restli-protocol-version": "2.0.0",
          },
          ...this.apiClient.transportConfig(heartbeatUrl),
        }
      )
      .catch((err: unknown) => {
        throw this.apiClient.transportError(err);
      });
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
