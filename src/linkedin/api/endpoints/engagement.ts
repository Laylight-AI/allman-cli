/**
 * Who engaged with a post: its reactions and its comments (with replies), as the post's own lists show them.
 *
 *   GET /voyager/api/feed/reactions?q=reactionType&sortOrder=REV_CHRON&threadUrn=urn:li:activity:<id>&start&count
 *   GET /voyager/api/feed/comments?q=comments&sortOrder=RELEVANCE&updateId=activity:<id>&start&count
 *
 * Both answer normalized: `data.paging.total` and `included` holding Reaction / Comment entities and the MiniProfile
 * (or MiniCompany) of each actor, joined by URN. Checked against a live post (184 reactions, 41 top-level comments).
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

/**
 * Pure parser — exposed for unit tests. LinkedIn lists the replies it includes before the comments they answer; they
 * are put back after their comment (a reply whose comment isn't on the page stays where it was).
 */
export function parseComments(raw: Raw): EngagementPage<PostComment> {
  const urns = byUrn(raw);
  const items: (PostComment & { _id: string | null; _parent: string | null })[] = [];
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
    items.push({
      ...who,
      text: text(e.commentV2) ?? text(e.comment),
      at: created,
      degree: distance ? (DEGREES[distance] ?? null) : null,
      reply: Boolean(e.parentCommentUrn),
      _id: commentId(e.entityUrn),
      _parent: e.parentCommentUrn ? commentId(e.parentCommentUrn) : null,
    });
  }
  const tops = new Set(items.filter((c) => !c.reply && c._id).map((c) => c._id));
  const ordered: typeof items = [];
  for (const c of items) {
    if (c.reply && c._parent && tops.has(c._parent)) continue; // placed under its comment below
    ordered.push(c, ...(c.reply ? [] : items.filter((r) => r.reply && r._parent === c._id)));
  }
  return {
    items: ordered.map(({ _id, _parent, ...c }) => c),
    total: raw.data?.paging?.total ?? null,
    fetched: fetchedOf(raw),
  };
}

export async function fetchReactions(
  client: LinkedInApiClient,
  activityId: string,
  start: number,
  count: number
): Promise<EngagementPage<PostReaction>> {
  const threadUrn = encodeURIComponent(`urn:li:activity:${activityId}`);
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
    url: `${API}/feed/comments?count=${count}&q=comments&sortOrder=RELEVANCE&start=${start}&updateId=${updateId}`,
  });
  return parseComments(raw);
}
