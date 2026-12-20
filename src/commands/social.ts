/**
 * allman posts | invitations | invitation | post | comment | react-post
 *
 *   allman posts [--profile <id>] [-n 20] --json     a member's posts (yours by default)
 *   allman invitations [--sent] --json                pending connection invitations
 *   allman invitation accept|ignore <id> <secret>     answer one you received
 *   allman post "<text>" [--connections]              publish a text post
 *   allman comment <post> "<text>"                    comment on a post
 *   allman react-post <post> [LIKE|PRAISE|…]          react to a post
 *
 * <post> is an activity URN, a feed URL, or the bare activity id. Request shapes
 * from linkedincli (MIT); see endpoints/social.ts. `--raw` prints LinkedIn's
 * answer as is, for checking the parsers against what LinkedIn sends now.
 */

import {
  activityIdOf,
  commentOnPost,
  createPost,
  fetchInvitationsRaw,
  fetchMemberPostsRaw,
  parseInvitations,
  parseMemberPosts,
  REACTIONS,
  type Reaction,
  reactToPost,
  respondToInvitation,
} from "../linkedin/api/endpoints/social.js";
import { loadSession } from "../linkedin/api/session.js";
import { resolveStorePath, Store } from "../store/index.js";
import * as output from "../utils/output.js";

interface Common {
  account?: string;
  store?: string;
  json?: boolean;
  raw?: boolean;
}

async function session(options: Common) {
  const store = new Store({ path: resolveStorePath(options.store) });
  await store.init();
  return loadSession(store, options.account);
}

async function run(
  options: Common,
  body: (s: Awaited<ReturnType<typeof session>>) => Promise<void>
) {
  let s: Awaited<ReturnType<typeof session>>;
  try {
    s = await session(options);
  } catch (err) {
    output.error(String((err as Error).message), 1);
    return;
  }
  try {
    await body(s);
  } catch (err) {
    output.error(String((err as Error).message), 1);
  }
}

function emitAll(items: unknown[], json: boolean | undefined, line: (item: never) => string): void {
  if (json) {
    for (const item of items) output.emitEvent(item as Record<string, unknown>);
    return;
  }
  for (const item of items) process.stdout.write(`${line(item as never)}\n`);
}

export async function postsCommand(
  options: Common & { profile?: string; limit?: number }
): Promise<void> {
  await run(options, async ({ apiClient, profileId }) => {
    const raw = await fetchMemberPostsRaw(
      apiClient,
      options.profile ?? profileId,
      options.limit ?? 20
    );
    if (options.raw) return output.printData(raw);
    emitAll(
      parseMemberPosts(raw),
      options.json,
      (p: ReturnType<typeof parseMemberPosts>[number]) => {
        const when = p.createdAt ? new Date(p.createdAt).toISOString().slice(0, 10) : "?";
        return `${when}  ${p.text.replace(/\s+/g, " ").slice(0, 100)}  (${p.url})`;
      }
    );
  });
}

export async function invitationsCommand(
  options: Common & { sent?: boolean; limit?: number }
): Promise<void> {
  await run(options, async ({ apiClient }) => {
    const direction = options.sent ? "sent" : "received";
    const raw = await fetchInvitationsRaw(apiClient, direction, options.limit ?? 100);
    if (options.raw) return output.printData(raw);
    emitAll(
      parseInvitations(raw, direction),
      options.json,
      (i: ReturnType<typeof parseInvitations>[number]) => {
        const who =
          [i.firstName, i.lastName].filter(Boolean).join(" ") || i.publicIdentifier || "?";
        return `${i.id}  ${who}${i.headline ? ` — ${i.headline}` : ""}  [${i.kind}]`;
      }
    );
  });
}

export async function invitationCommand(
  action: string,
  id: string,
  secret: string,
  options: Common
): Promise<void> {
  if (action !== "accept" && action !== "ignore") {
    output.error('Use "accept" or "ignore".', 1);
    return;
  }
  await run(options, async ({ apiClient }) => {
    await respondToInvitation(apiClient, id, secret, action);
    if (options.json) output.printData({ ok: true, action, id });
    else output.success(`Invitation ${id}: ${action}ed.`);
  });
}

export async function postCommand(
  body: string,
  options: Common & { connections?: boolean }
): Promise<void> {
  if (!body.trim()) {
    output.error("A post needs text.", 1);
    return;
  }
  await run(options, async ({ apiClient }) => {
    const { shareUrn, raw } = await createPost(
      apiClient,
      body,
      options.connections ? "connections" : "anyone"
    );
    if (options.raw) return output.printData(raw);
    if (options.json) output.printData({ ok: true, shareUrn });
    else output.success(`Posted${shareUrn ? ` (${shareUrn})` : ""}.`);
  });
}

export async function commentCommand(target: string, body: string, options: Common): Promise<void> {
  const id = activityIdOf(target);
  if (!id || !body.trim()) {
    output.error("Give a post (activity URN, feed URL or id) and the comment text.", 1);
    return;
  }
  await run(options, async ({ apiClient }) => {
    await commentOnPost(apiClient, id, body);
    if (options.json) output.printData({ ok: true, activityId: id });
    else output.success("Commented.");
  });
}

export async function reactPostCommand(
  target: string,
  reaction: string | undefined,
  options: Common
): Promise<void> {
  const id = activityIdOf(target);
  const kind = (reaction ?? "LIKE").toUpperCase() as Reaction;
  if (!id || !REACTIONS.includes(kind)) {
    output.error(`Give a post and one of ${REACTIONS.join(", ")}.`, 1);
    return;
  }
  await run(options, async ({ apiClient }) => {
    await reactToPost(apiClient, id, kind);
    if (options.json) output.printData({ ok: true, activityId: id, reaction: kind });
    else output.success(`Reacted ${kind}.`);
  });
}
