/**
 * allman engagement — who reacted to a post and who commented on it.
 *
 * Usage:
 *   allman engagement <post> [--only reactions|comments] [-n 100] [--json]
 *
 * <post>: an activity URN, feed URL or activity id (from `allman posts`). Read-only, paged 50 at a time with the usual
 * random delay. People carry their slug, so they go straight to `allman connect` or `allman send`.
 */

import {
  type EngagementPage,
  fetchComments,
  fetchReactions,
  fetchReplies,
  type PostComment,
  type PostReaction,
  threaded,
} from "../linkedin/api/endpoints/engagement.js";
import { activityIdOf } from "../linkedin/api/endpoints/social.js";
import { loadSession } from "../linkedin/api/session.js";
import { resolveStorePath, Store } from "../store/index.js";
import * as output from "../utils/output.js";
import { DEFAULT_PAGE_DELAY, randomPageSleep } from "../utils/random-delay.js";

export interface EngagementOptions {
  account?: string;
  /** The post's shareUrn (from `allman posts`): where an older post's reactions are when its activity has none. */
  share?: string;
  store?: string;
  json?: boolean;
  limit?: number;
  only?: string;
}

const PAGE = 50;
const MAX = 500;

/** Every page of one list, up to `limit`. */
export async function collect<T>(
  fetchPage: (start: number, count: number) => Promise<EngagementPage<T>>,
  limit: number,
  pause: () => Promise<void> = () => randomPageSleep(DEFAULT_PAGE_DELAY)
): Promise<{ items: T[]; total: number | null }> {
  const items: T[] = [];
  let total: number | null = null;
  // LinkedIn may send fewer than asked for: the next page starts after what this one held.
  for (let start = 0; items.length < limit; ) {
    if (start > 0) await pause();
    const page = await fetchPage(start, PAGE);
    total ??= page.total;
    items.push(...page.items.slice(0, limit - items.length));
    if (!(page.fetched > 0)) break; // nothing more, or a page that says nothing: never ask for it again
    start += page.fetched;
    if (total !== null && start >= total) break;
  }
  return { items, total };
}

/**
 * The replies LinkedIn left out: for each top-level comment that says it has more replies than came with it, its
 * thread is read on its own, paced. Replies already there aren't repeated.
 */
export async function withAllReplies(
  comments: PostComment[],
  fetchThread: (
    comment: string,
    start: number,
    count: number
  ) => Promise<EngagementPage<PostComment>>,
  pause: () => Promise<void> = () => randomPageSleep(DEFAULT_PAGE_DELAY)
): Promise<PostComment[]> {
  const all = [...comments];
  const have = new Set(all.map((c) => c.commentId).filter(Boolean));
  for (const top of comments) {
    if (top.reply || !top.commentId || !top.replyCount) continue;
    const bundled = comments.filter((c) => c.parentId === top.commentId).length;
    if (bundled >= top.replyCount) continue;
    await pause();
    const thread = await collect(
      (s, c) => fetchThread(top.commentId as string, s, c),
      REPLIES_PER_THREAD,
      pause
    );
    for (const r of thread.items) {
      if (r.commentId && have.has(r.commentId)) continue;
      if (r.commentId) have.add(r.commentId);
      all.push(r);
    }
  }
  return threaded(all);
}

const REPLIES_PER_THREAD = 200;

const isNotFound = (err: unknown) => {
  const e = err as { statusCode?: number; message?: string };
  return e?.statusCode === 404 || /\bHTTP 404\b/.test(e?.message ?? "");
};

/**
 * A post's reactions from its activity, else (404) from its ugcPost. Some older posts keep them under neither (their
 * shareUrn is a share): those come back `unavailable`, so the comments are still read and the caller knows why.
 */
export async function reactionsOf(
  read: (thread: string) => Promise<{ items: PostReaction[]; total: number | null }>,
  activityId: string,
  share?: string
): Promise<{ items: PostReaction[]; total: number | null; unavailable?: boolean }> {
  try {
    return await read(activityId);
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
  if (share?.startsWith("urn:li:ugcPost:")) {
    try {
      return await read(share);
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }
  return { items: [], total: null, unavailable: true };
}

export async function engagementCommand(post: string, options: EngagementOptions): Promise<void> {
  const activityId = activityIdOf(post);
  if (!activityId) {
    output.error(
      `"${post}" is not a post: give its activity URN, feed URL or id (from \`allman posts\`).`,
      1
    );
    return;
  }
  const only = options.only?.toLowerCase();
  if (only && only !== "reactions" && only !== "comments") {
    output.error("--only takes reactions or comments", 1);
    return;
  }
  const store = new Store({ path: resolveStorePath(options.store) });
  await store.init();
  let session: Awaited<ReturnType<typeof loadSession>>;
  try {
    session = await loadSession(store, options.account);
  } catch (err) {
    output.error(String((err as Error).message), 1);
    return;
  }
  const client = session.apiClient;
  const limit = Math.min(Math.max(options.limit ?? 100, 1), MAX);

  let reactions: { items: PostReaction[]; total: number | null } | null = null;
  let comments: { items: PostComment[]; total: number | null } | null = null;
  try {
    if (only !== "comments") {
      reactions = await reactionsOf(
        (thread) => collect((s, c) => fetchReactions(client, thread, s, c), limit),
        activityId,
        options.share
      );
    }
    if (only !== "reactions") {
      if (reactions) await randomPageSleep(DEFAULT_PAGE_DELAY);
      comments = await collect((s, c) => fetchComments(client, activityId, s, c), limit);
      comments.items = await withAllReplies(comments.items, (id, s, c) =>
        fetchReplies(client, activityId, id, s, c)
      );
    }
  } catch (err) {
    output.error(`Could not read the post's engagement: ${(err as Error).message}`, 1);
    return;
  }

  if (options.json) {
    output.setJsonMode(true);
    output.printData({ post: `urn:li:activity:${activityId}`, reactions, comments });
    return;
  }
  if (reactions) {
    output.info(`Reactions: ${reactions.items.length} of ${reactions.total ?? "?"}`);
    for (const r of reactions.items)
      output.info(`  ${r.type ?? "?"}  ${r.name ?? "?"} — ${r.headline ?? ""}`);
  }
  if (comments) {
    output.info(`Comments: ${comments.items.length} of ${comments.total ?? "?"} top-level`);
    for (const c of comments.items) {
      output.info(
        `  ${c.reply ? "  ↳ " : ""}${c.name ?? "?"}: ${(c.text ?? "").replace(/\s+/g, " ").slice(0, 120)}`
      );
    }
  }
}
