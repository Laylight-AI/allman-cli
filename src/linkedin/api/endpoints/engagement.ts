/**
 * Who engaged with a post: its reactions and its comments (with replies), as the post's own lists show them.
 *
 *   GET /voyager/api/feed/reactions?q=reactionType&sortOrder=REV_CHRON&threadUrn=urn:li:activity:<id>&start&count
 *   GET /voyager/api/feed/comments?q=comments&sortOrder=RELEVANCE&updateId=activity:<id>&start&count
 *
 *   GET /voyager/api/feed/comments?q=comments&sortOrder=CHRON&updateId=comment:(activity:<id>,<comment id>)  (a thread)
 *
 * All answer normalized: `data.paging.total` and `included` holding Reaction / Comment entities and the MiniProfile
 * (or MiniCompany) of each actor, joined by URN. Comments are read in time order: "relevance" (the default view)
 * leaves some out. A comment comes with only its first replies; its SocialActivityCounts says how many it has, and
 * the thread request reads the rest. Checked against a live post (184 reactions, 41 top-level comments).
 */
import type { LinkedInApiClient } from "../client.js";

const API = "https://www.linkedin.com/voyager/api";

export interface Engager {
  /** "person" or, for a company page reacting, "company". */
  kind: "person" | "company";
  name: string | null;
  /** The person's vanity name (linkedin.com/in/<slug>), for send/connect. */
  slug: string | null;
  /** The flagship profile id (ACo…), or the company id. */
  id: string | null;
  headline: string | null;
}

export interface PostReaction extends Engager {
  /** LIKE, PRAISE, APPRECIATION, EMPATHY, INTEREST, ENTERTAINMENT. */
  type: string | null;
}

export interface PostComment extends Engager {
  text: string | null;
  /** ISO time. */
  at: string | null;
  /** 1st/2nd/3rd from the viewer, when LinkedIn says. */
  degree: string | null;
  /** True for a reply to another comment. */
  reply: boolean;
  /** The comment's own id, and for a reply the id of the comment it answers. */
  commentId: string | null;
  parentId: string | null;
  /** How many replies LinkedIn says a top-level comment has. */
  replyCount: number | null;
}

export interface EngagementPage<T> {
  items: T[];
  total: number | null;
  /** How many of the paged list (top-level comments, reactions) this page held: where the next page starts. */
  fetched: number;
}

type Entity = Record<string, unknown> & { $type?: string; entityUrn?: string };
type Raw = { data?: { paging?: { total?: number }; "*elements"?: unknown[] }; included?: Entity[] };

const fetchedOf = (raw: Raw) => raw.data?.["*elements"]?.length ?? 0;

const DEGREES: Record<string, string> = {
  DISTANCE_1: "1st",
  DISTANCE_2: "2nd",
  DISTANCE_3: "3rd+",
  OUT_OF_NETWORK: "3rd+",
};

const text = (v: unknown): string | null => {
  const t = typeof v === "string" ? v : (v as { text?: unknown } | undefined)?.text;
  return typeof t === "string" && t.trim() ? t.trim() : null;
};

function byUrn(raw: Raw): Map<string, Entity> {
  const map = new Map<string, Entity>();
  for (const e of raw.included ?? []) if (e.entityUrn) map.set(e.entityUrn, e);
  return map;
}

function person(profile: Entity | undefined, fallbackName: string | null): Engager {
  const name = [profile?.firstName, profile?.lastName]
    .filter((p) => typeof p === "string" && p)
    .join(" ");
  return {
    kind: "person",
    name: name || fallbackName,
    slug: typeof profile?.publicIdentifier === "string" ? profile.publicIdentifier : null,
    id: /fs_miniProfile:([^,)]+)/.exec(String(profile?.entityUrn ?? ""))?.[1] ?? null,
    headline: text(profile?.occupation),
  };
}

/** Pure parser — exposed for unit tests. */
export function parseReactions(raw: Raw): EngagementPage<PostReaction> {
  const urns = byUrn(raw);
  const items: PostReaction[] = [];
  for (const e of raw.included ?? []) {
    if (!(e.$type ?? "").endsWith(".Reaction")) continue;
    const actor = String(e.actorUrn ?? "");
    const type = typeof e.reactionType === "string" ? e.reactionType : null;
    const company = /fs_normalized_company:(\d+)/.exec(actor)?.[1];
    if (company) {
      items.push({
        kind: "company",
        name: text(e.name),
        slug: null,
        id: company,
        headline: text(e.description),
        type,
      });
      continue;
    }
    items.push({ ...person(urns.get(actor), text(e.name)), type });
  }
  return { items, total: raw.data?.paging?.total ?? null, fetched: fetchedOf(raw) };
}

/** A comment's own id in either of LinkedIn's URN forms, (id,activity:…) or (activity:…,id): not the post's. */
export function commentId(urn: unknown): string | null {
  return /(?<!activity:)\b(\d{15,})\b/.exec(String(urn ?? ""))?.[1] ?? null;
}

/** Replies after the comment they answer (LinkedIn lists the ones it includes first); a reply whose comment isn't
 * here stays where it was. */
export function threaded(items: PostComment[]): PostComment[] {
  const tops = new Set(items.filter((c) => !c.reply && c.commentId).map((c) => c.commentId));
  const ordered: PostComment[] = [];
  for (const c of items) {
    if (c.reply && c.parentId && tops.has(c.parentId)) continue; // placed under its comment below
    ordered.push(c, ...(c.reply ? [] : items.filter((r) => r.reply && r.parentId === c.commentId)));
  }
  return ordered;
}

/** Pure parser — exposed for unit tests. `parent` marks every comment of a thread read on its own as its reply. */
export function parseComments(raw: Raw, parent?: string): EngagementPage<PostComment> {
  const urns = byUrn(raw);
  const replies = new Map<string, number>();
  for (const e of raw.included ?? []) {
    if (!(e.$type ?? "").endsWith(".SocialActivityCounts")) continue;
    const id = /urn:li:comment:/.test(String(e.entityUrn ?? "")) ? commentId(e.entityUrn) : null;
    if (id && typeof e.numComments === "number") replies.set(id, e.numComments);
  }
  const items: PostComment[] = [];
  for (const e of raw.included ?? []) {
    if (!(e.$type ?? "").endsWith(".Comment")) continue;
    const commenter = (e.commenter ?? {}) as Record<string, unknown>;
    const profileUrn = String(commenter["*miniProfile"] ?? "");
    const company = /company:(\d+)/.exec(
      String(commenter["*miniCompany"] ?? commenter.urn ?? "")
    )?.[1];
    const who: Engager = company
      ? { kind: "company", name: null, slug: null, id: company, headline: null }
      : person(urns.get(profileUrn), null);
    const created =
      typeof e.createdTime === "number" ? new Date(e.createdTime).toISOString() : null;
    const distance = (commenter.distance as { value?: string } | undefined)?.value;
    const id = commentId(e.entityUrn);
    const answers = parent ?? (e.parentCommentUrn ? commentId(e.parentCommentUrn) : null);
    items.push({
      ...who,
      text: text(e.commentV2) ?? text(e.comment),
      at: created,
      degree: distance ? (DEGREES[distance] ?? null) : null,
      reply: Boolean(parent || e.parentCommentUrn),
      commentId: id,
      parentId: answers,
      replyCount: !(parent || e.parentCommentUrn) && id ? (replies.get(id) ?? null) : null,
    });
  }
  return {
    items: threaded(items),
    total: raw.data?.paging?.total ?? null,
    fetched: fetchedOf(raw),
  };
}

/**
 * One page of a post's reactions. `thread` is the URN they hang off: the activity for most posts; some older ones
 * answer 404 there and keep them under their ugcPost URN (the post's shareUrn) instead.
 */
export async function fetchReactions(
  client: LinkedInApiClient,
  thread: string,
  start: number,
  count: number
): Promise<EngagementPage<PostReaction>> {
  const threadUrn = encodeURIComponent(
    /^urn:li:/.test(thread) ? thread : `urn:li:activity:${thread}`
  );
  const raw = await client.request<Raw>({
    method: "GET",
    url: `${API}/feed/reactions?count=${count}&q=reactionType&sortOrder=REV_CHRON&start=${start}&threadUrn=${threadUrn}`,
  });
  return parseReactions(raw);
}

export async function fetchComments(
  client: LinkedInApiClient,
  activityId: string,
  start: number,
  count: number
): Promise<EngagementPage<PostComment>> {
  const updateId = encodeURIComponent(`activity:${activityId}`);
  const raw = await client.request<Raw>({
    method: "GET",
    url: `${API}/feed/comments?count=${count}&q=comments&sortOrder=CHRON&start=${start}&updateId=${updateId}`,
  });
  return parseComments(raw);
}

/** One page of a comment's replies. */
export async function fetchReplies(
  client: LinkedInApiClient,
  activityId: string,
  comment: string,
  start: number,
  count: number
): Promise<EngagementPage<PostComment>> {
  // encodeURIComponent leaves ( and ) alone, and LinkedIn refuses them raw here (400).
  const updateId = encodeURIComponent(`comment:(activity:${activityId},${comment})`)
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29");
  const raw = await client.request<Raw>({
    method: "GET",
    url: `${API}/feed/comments?count=${count}&q=comments&sortOrder=CHRON&start=${start}&updateId=${updateId}`,
  });
  return parseComments(raw, comment);
}
