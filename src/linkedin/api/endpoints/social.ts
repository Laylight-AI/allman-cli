/**
 * Posts, invitations and engagement: a member's own posts, pending connection
 * invitations (received and sent, accept / ignore), and publishing, commenting
 * and reacting.
 *
 * The request shapes are ported from linkedincli (github.com/bcharleson/linkedincli,
 * MIT, © Brandon Charleson): `profile posts`, `connections received|sent|accept|reject`,
 * `posts create`, `engage comment|react`. The parsers are ours and read LinkedIn's
 * normalized JSON defensively: anything they can't place is left out, not guessed.
 */

import { encodeUrn } from "../../../utils/urn.js";
import type { LinkedInApiClient } from "../client.js";

const API = "https://www.linkedin.com/voyager/api";
// The web app's member-posts query (profile → Activity → Posts). linkedincli's REST
// identity/profileUpdatesV2 now answers 400. Query ids change when LinkedIn ships;
// capture the new one from linkedin.com when this one stops answering.
const MEMBER_POSTS_QUERY = "voyagerFeedDashProfileUpdates.be2623b61657a92a693eb8d9c67aeec0";

type Json = Record<string, unknown>;

export interface MemberPost {
  /** urn:li:activity:<id> — what comments and reactions take. */
  activityUrn: string;
  activityId: string;
  shareUrn: string | null;
  text: string;
  /** ms since epoch, from the activity id (LinkedIn ids carry their creation time). */
  createdAt: number | null;
  url: string;
  likes: number | null;
  comments: number | null;
  reposts: number | null;
}

export interface Invitation {
  id: string;
  sharedSecret: string | null;
  direction: "received" | "sent";
  sentAt: number | null;
  message: string | null;
  /** The other person. */
  firstName: string | null;
  lastName: string | null;
  headline: string | null;
  publicIdentifier: string | null;
  profileUrn: string | null;
  /** CONNECTION, or another kind (an event, a page) LinkedIn lists in the same place. */
  kind: string;
}

// ---------------------------------------------------------------------------
// Normalized JSON
// ---------------------------------------------------------------------------

function included(raw: unknown): Json[] {
  const list = (raw as { included?: unknown })?.included;
  return Array.isArray(list) ? (list.filter((x) => x && typeof x === "object") as Json[]) : [];
}

function byUrn(items: Json[]): Map<string, Json> {
  const map = new Map<string, Json>();
  for (const item of items) {
    const urn = item.entityUrn ?? item.urn ?? item.dashEntityUrn;
    if (typeof urn === "string") map.set(urn, item);
  }
  return map;
}

function text(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const inner = (value as Json).text;
    if (typeof inner === "string") return inner;
    if (inner && typeof inner === "object") return text(inner);
  }
  return null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** LinkedIn's activity ids start with the creation time in ms (the top 41 bits). */
export function activityTime(id: string): number | null {
  try {
    const ms = Number(BigInt(id) >> 22n);
    return ms > 1_000_000_000_000 && ms < 4_000_000_000_000 ? ms : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Posts
// ---------------------------------------------------------------------------

export async function fetchMemberPostsRaw(
  client: LinkedInApiClient,
  profileId: string,
  count = 20,
  start = 0
): Promise<unknown> {
  // Rest.li variables, not JSON: built by hand so the URN is encoded once and the brackets stay as they are.
  const variables = `(count:${count},start:${start},profileUrn:${encodeUrn(`urn:li:fsd_profile:${profileId}`)})`;
  return client.request({
    method: "GET",
    url: `${API}/graphql?includeWebMetadata=true&variables=${variables}&queryId=${MEMBER_POSTS_QUERY}`,
  });
}

export function parseMemberPosts(raw: unknown): MemberPost[] {
  const items = included(raw);
  const index = byUrn(items);
  const posts: MemberPost[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    // Dash updates carry metadata.backendUrn; the older REST ones updateMetadata.urn.
    const meta = (item.metadata ?? item.updateMetadata) as Json | undefined;
    const urn = meta?.backendUrn ?? meta?.urn;
    const activityUrn = typeof urn === "string" ? urn : null;
    if (!activityUrn?.startsWith("urn:li:activity:") || seen.has(activityUrn)) continue;
    // A repost's own commentary can be empty; the post it shares is a separate entity.
    const body = text(item.commentary) ?? "";
    seen.add(activityUrn);
    const activityId = activityUrn.slice("urn:li:activity:".length);
    const detail =
      index.get(String(item["*socialDetail"] ?? "")) ?? (item.socialDetail as Json | undefined);
    const counts =
      index.get(String(detail?.["*totalSocialActivityCounts"] ?? "")) ??
      (detail?.totalSocialActivityCounts as Json | undefined);
    const shareUrn = typeof meta?.shareUrn === "string" ? meta.shareUrn : null;
    posts.push({
      activityUrn,
      activityId,
      shareUrn,
      text: body,
      createdAt: activityTime(activityId),
      url: `https://www.linkedin.com/feed/update/${activityUrn}/`,
      likes: num(counts?.numLikes),
      comments: num(counts?.numComments),
      reposts: num(counts?.numShares),
    });
  }
  return posts.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

// ---------------------------------------------------------------------------
// Invitations
// ---------------------------------------------------------------------------

export async function fetchInvitationsRaw(
  client: LinkedInApiClient,
  direction: "received" | "sent",
  count = 100,
  start = 0
): Promise<unknown> {
  if (direction === "received") {
    return client.request({
      method: "GET",
      url: `${API}/relationships/invitationViews`,
      params: {
        start: String(start),
        count: String(count),
        includeInsights: "true",
        q: "receivedInvitation",
      },
    });
  }
  return client.request({
    method: "GET",
    url: `${API}/relationships/sentInvitationViewsV2`,
    params: {
      start: String(start),
      count: String(count),
      invitationType: "CONNECTION",
      q: "invitationType",
    },
  });
}

export function parseInvitations(raw: unknown, direction: "received" | "sent"): Invitation[] {
  const items = included(raw);
  const index = byUrn(items);
  const out: Invitation[] = [];
  for (const item of items) {
    const urn = String(item.entityUrn ?? "");
    if (!("sharedSecret" in item) && !urn.includes("Invitation")) continue;
    if (!urn.includes("nvitation")) continue;
    const id = urn.split(":").pop() ?? "";
    if (!id || out.some((o) => o.id === id)) continue;
    const personKey = direction === "received" ? "*fromMember" : "*toMember";
    const person =
      index.get(String(item[personKey] ?? item["*inviter"] ?? item["*invitee"] ?? "")) ??
      ((item[personKey.slice(1)] ?? null) as Json | null);
    out.push({
      id,
      sharedSecret: typeof item.sharedSecret === "string" ? item.sharedSecret : null,
      direction,
      sentAt: num(item.sentTime),
      message: typeof item.message === "string" ? item.message : null,
      firstName: (person?.firstName as string) ?? null,
      lastName: (person?.lastName as string) ?? null,
      headline: (person?.occupation as string) ?? (person?.headline as string) ?? null,
      publicIdentifier: (person?.publicIdentifier as string) ?? null,
      profileUrn: (person?.dashEntityUrn as string) ?? (person?.entityUrn as string) ?? null,
      // invitationType says which list it came from (SENT, …); an event or page invite says so separately.
      kind: item.fromEvent ? "EVENT" : String(item.genericInvitationType ?? "CONNECTION"),
    });
  }
  return out;
}

export async function respondToInvitation(
  client: LinkedInApiClient,
  id: string,
  sharedSecret: string,
  action: "accept" | "ignore"
): Promise<void> {
  await client.request({
    method: "POST",
    url: `${API}/relationships/invitations/${encodeURIComponent(id)}`,
    params: { action },
    data: { invitationId: id, invitationSharedSecret: sharedSecret, isGenericInvitation: false },
  });
}

// ---------------------------------------------------------------------------
// Publishing and engaging
// ---------------------------------------------------------------------------

export async function createPost(
  client: LinkedInApiClient,
  body: string,
  visibility: "anyone" | "connections" = "anyone"
): Promise<{ shareUrn: string | null; raw: unknown }> {
  const raw = await client.request({
    method: "POST",
    url: `${API}/contentcreation/normShares`,
    data: {
      visibleToConnectionsOnly: visibility === "connections",
      externalAudienceProviders: [],
      commentaryV2: { text: body, attributes: [] },
      origin: "FEED",
      allowedCommentersScope: "ALL",
      postState: "PUBLISHED",
      media: [],
    },
  });
  const urn = JSON.stringify(raw ?? "").match(/urn:li:share:\d+/);
  return { shareUrn: urn ? urn[0] : null, raw };
}

export async function commentOnPost(
  client: LinkedInApiClient,
  activityId: string,
  body: string
): Promise<void> {
  await client.request({
    method: "POST",
    url: `${API}/feed/comments`,
    params: { action: "create" },
    data: { updateId: `activity:${activityId}`, commentaryV2: { text: body, attributes: [] } },
  });
}

export const REACTIONS = [
  "LIKE",
  "PRAISE",
  "APPRECIATION",
  "EMPATHY",
  "INTEREST",
  "ENTERTAINMENT",
] as const;
export type Reaction = (typeof REACTIONS)[number];

export async function reactToPost(
  client: LinkedInApiClient,
  activityId: string,
  reaction: Reaction
): Promise<void> {
  await client.request({
    method: "POST",
    url: `${API}/voyagerSocialDashReactions`,
    params: { threadUrn: `urn:li:activity:${activityId}` },
    data: { reactionType: reaction },
  });
}

/** `urn:li:activity:123`, a feed URL with it, or a bare id -> `123`. */
export function activityIdOf(target: string): string | null {
  const match = target.match(/activity[:%3A]+(\d{10,})/i) ?? target.match(/^(\d{10,})$/);
  return match?.[1] ?? null;
}
