/** A post's reactions and comments, in the normalized shape LinkedIn answers with. Synthetic people. */
import { describe, expect, it, vi } from "vitest";
import { collect, reactionsOf, withAllReplies } from "../../src/commands/engagement.js";
import {
  type PostComment,
  parseComments,
  parseReactions,
} from "../../src/linkedin/api/endpoints/engagement.js";

const profile = (id: string, first: string, last: string, slug: string, occupation: string) => ({
  $type: "com.linkedin.voyager.identity.shared.MiniProfile",
  entityUrn: `urn:li:fs_miniProfile:${id}`,
  firstName: first,
  lastName: last,
  publicIdentifier: slug,
  occupation,
});

describe("parseReactions", () => {
  it("names each person (or company page) and how they reacted", () => {
    const raw = {
      data: { paging: { total: 184 }, "*elements": ["r1", "r2"] },
      included: [
        {
          $type: "com.linkedin.voyager.feed.shared.Reaction",
          actorUrn: "urn:li:fs_miniProfile:ACoA1",
          reactionType: "PRAISE",
          name: { text: "Jane Roe" },
        },
        {
          $type: "com.linkedin.voyager.feed.shared.Reaction",
          actorUrn: "urn:li:fs_normalized_company:146733877",
          reactionType: "LIKE",
          name: { text: "Acme" },
          description: { text: "351 followers" },
        },
        profile("ACoA1", "Jane", "Roe", "janeroe", "Head of Sales"),
      ],
    };
    expect(parseReactions(raw)).toEqual({
      total: 184,
      fetched: 2,
      items: [
        {
          kind: "person",
          name: "Jane Roe",
          slug: "janeroe",
          id: "ACoA1",
          headline: "Head of Sales",
          type: "PRAISE",
        },
        {
          kind: "company",
          name: "Acme",
          slug: null,
          id: "146733877",
          headline: "351 followers",
          type: "LIKE",
        },
      ],
    });
  });
});

describe("parseComments", () => {
  it("reads the commenter, text, time, degree and whether it is a reply", () => {
    const comment = (id: string, who: string, said: string, parent?: string) => ({
      $type: "com.linkedin.voyager.feed.Comment",
      entityUrn: `urn:li:fs_objectComment:(${id},activity:1)`,
      commenter: {
        "*miniProfile": `urn:li:fs_miniProfile:${who}`,
        distance: { value: "DISTANCE_1" },
      },
      commentV2: { text: said },
      createdTime: 1797334464863,
      ...(parent ? { parentCommentUrn: parent } : {}),
    });
    const raw = {
      data: { paging: { total: 41 } },
      included: [
        comment("1", "ACoA2", "i disagree, its useful"),
        comment("2", "ACoA1", "fair point", "urn:li:comment:(activity:1,1)"),
        profile("ACoA2", "Eddy", "Davies", "eddydavies", "CTO"),
        profile("ACoA1", "Jane", "Roe", "janeroe", "Head of Sales"),
      ],
    };
    const { items, total } = parseComments(raw);
    expect(total).toBe(41);
    expect(items[0]).toEqual({
      kind: "person",
      name: "Eddy Davies",
      slug: "eddydavies",
      id: "ACoA2",
      headline: "CTO",
      text: "i disagree, its useful",
      at: new Date(1797334464863).toISOString(),
      degree: "1st",
      reply: false,
      commentId: null,
      parentId: null,
      replyCount: null,
    });
    expect(items[1]).toMatchObject({ name: "Jane Roe", reply: true });
  });

  it("puts each reply after the comment it answers, as LinkedIn lists them first", () => {
    const c = (id: string, said: string, parent?: string) => ({
      $type: "com.linkedin.voyager.feed.Comment",
      entityUrn: `urn:li:fs_objectComment:(${id},activity:7538547195185139712)`,
      commenter: {},
      commentV2: { text: said },
      ...(parent
        ? { parentCommentUrn: `urn:li:comment:(activity:7538547195185139712,${parent})` }
        : {}),
    });
    const A = "7538567135313223680";
    const B = "7538567135313223681";
    const raw = {
      included: [
        c("7538567135313223690", "reply to A", A),
        c(A, "A"),
        c(B, "B"),
        c("7538567135313223691", "orphan", "7538567135313220000"),
      ],
    };
    expect(parseComments(raw).items.map((x) => x.text)).toEqual(["A", "reply to A", "B", "orphan"]);
  });
});

describe("collect", () => {
  it("pages from where the last page ended, until the total, the limit or an empty page", async () => {
    // LinkedIn sends 35 though 50 were asked for: the next page must start at 35, not 50.
    const page = vi.fn(async (start: number) => {
      const n = start < 41 ? Math.min(35, 41 - start) : 0;
      return { items: Array(n).fill(start), total: 41, fetched: n };
    });
    const pause = vi.fn(async () => {});
    expect((await collect(page, 500, pause)).items).toHaveLength(41);
    expect(page.mock.calls.map((c) => c[0])).toEqual([0, 35]);
    expect((await collect(page, 20, pause)).items).toHaveLength(20);
  });
  it("stops on a page that says nothing came", async () => {
    const page = vi.fn(async () => ({ items: [], total: 99, fetched: 0 }));
    expect((await collect(page, 500, async () => {})).items).toEqual([]);
    expect(page).toHaveBeenCalledTimes(1);
  });
});

describe("withAllReplies", () => {
  const top = (id: string, replyCount: number): PostComment => ({
    kind: "person",
    name: id,
    slug: null,
    id: null,
    headline: null,
    text: id,
    at: null,
    degree: null,
    reply: false,
    commentId: id,
    parentId: null,
    replyCount,
  });
  const reply = (id: string, parent: string): PostComment => ({
    ...top(id, 0),
    reply: true,
    parentId: parent,
    replyCount: null,
  });

  it("reads only the threads with replies left out, and doesn't repeat the ones already there", async () => {
    const comments = [reply("a1", "A"), top("A", 3), top("B", 1), reply("b1", "B"), top("C", 0)];
    const fetchThread = vi.fn(async (id: string) => ({
      items: id === "A" ? [reply("a1", "A"), reply("a2", "A"), reply("a3", "A")] : [],
      total: 3,
      fetched: 3,
    }));
    const all = await withAllReplies(comments, fetchThread, async () => {});
    expect(fetchThread.mock.calls.map((c) => c[0])).toEqual(["A"]); // B has its one reply, C none
    expect(all.map((c) => c.commentId)).toEqual(["A", "a1", "a2", "a3", "B", "b1", "C"]);
  });
});

describe("parseComments reply counts", () => {
  it("reads how many replies each comment has, and marks a thread's comments as its replies", () => {
    const raw = {
      included: [
        {
          $type: "com.linkedin.voyager.feed.Comment",
          entityUrn: "urn:li:fs_objectComment:(7538581516063264769,activity:7538547195185139712)",
          commenter: {},
          commentV2: { text: "top" },
        },
        {
          $type: "com.linkedin.voyager.feed.shared.SocialActivityCounts",
          entityUrn:
            "urn:li:fs_socialActivityCounts:urn:li:comment:(activity:7538547195185139712,7538581516063264769)",
          numComments: 4,
        },
      ],
    };
    expect(parseComments(raw).items[0]).toMatchObject({
      commentId: "7538581516063264769",
      replyCount: 4,
      reply: false,
    });
    expect(parseComments(raw, "7538000000000000000").items[0]).toMatchObject({
      reply: true,
      parentId: "7538000000000000000",
      replyCount: null,
    });
  });
});

describe("reactionsOf", () => {
  const found = { items: [], total: 10 };
  const notFound = Object.assign(new Error("LinkedIn API error: HTTP 404"), { statusCode: 404 });

  it("reads the activity, and an older post's ugcPost when the activity has none", async () => {
    const read = vi.fn(async (thread: string) => {
      if (thread === "7521161371636457473") throw notFound;
      return found;
    });
    expect(
      await reactionsOf(read, "7521161371636457473", "urn:li:ugcPost:7520848358798794753")
    ).toBe(found);
    expect(read.mock.calls.map((c) => c[0])).toEqual([
      "7521161371636457473",
      "urn:li:ugcPost:7520848358798794753",
    ]);
  });
  it("says unavailable when neither has them, and never asks a share", async () => {
    const read = vi.fn(async () => {
      throw notFound;
    });
    expect(await reactionsOf(read, "1", "urn:li:share:2")).toEqual({
      items: [],
      total: null,
      unavailable: true,
    });
    expect(read).toHaveBeenCalledTimes(1);
  });
  it("passes on any other failure", async () => {
    const read = vi.fn(async () => {
      throw new Error("LinkedIn API error: HTTP 429");
    });
    await expect(reactionsOf(read, "1")).rejects.toThrow("429");
  });
});
