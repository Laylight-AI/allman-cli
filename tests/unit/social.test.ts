import { describe, expect, it } from "vitest";
import type { LinkedInApiClient } from "../../src/linkedin/api/client.js";
import {
  activityIdOf,
  activityTime,
  commentOnPost,
  createPost,
  fetchMemberPostsRaw,
  parseInvitations,
  parseMemberPosts,
  reactToPost,
  respondToInvitation,
} from "../../src/linkedin/api/endpoints/social.js";

// 7406000000000000000 >> 22 = 1765741248211 ms (Dec 2025): LinkedIn ids carry their creation time.
const ACTIVITY = "7406000000000000000";

function recorder() {
  const calls: Array<Record<string, unknown>> = [];
  const client = {
    request: async (options: Record<string, unknown>) => {
      calls.push(options);
      return { value: { entityUrn: "urn:li:share:7406000000000000001" } };
    },
  } as unknown as LinkedInApiClient;
  return { client, calls };
}

describe("posts", () => {
  it("reads a post's text, counts and time from the normalized answer", () => {
    const raw = {
      data: { "*elements": ["urn:li:fs_updateV2:x"] },
      included: [
        {
          $type: "com.linkedin.voyager.feed.render.UpdateV2",
          entityUrn: "urn:li:fs_updateV2:x",
          updateMetadata: { urn: `urn:li:activity:${ACTIVITY}`, shareUrn: "urn:li:share:1" },
          commentary: { text: { text: "Shipped it." } },
          "*socialDetail": "urn:li:fs_socialDetail:x",
        },
        {
          entityUrn: "urn:li:fs_socialDetail:x",
          "*totalSocialActivityCounts": "urn:li:fs_counts:x",
        },
        { entityUrn: "urn:li:fs_counts:x", numLikes: 12, numComments: 3, numShares: 1 },
      ],
    };
    const [post] = parseMemberPosts(raw);
    expect(post).toMatchObject({
      activityUrn: `urn:li:activity:${ACTIVITY}`,
      text: "Shipped it.",
      likes: 12,
      comments: 3,
      reposts: 1,
      url: `https://www.linkedin.com/feed/update/urn:li:activity:${ACTIVITY}/`,
    });
    expect(post?.createdAt).toBe(activityTime(ACTIVITY));
    expect(new Date(post?.createdAt ?? 0).getUTCFullYear()).toBe(2025);
  });

  it("asks for the member's share feed", async () => {
    const { client, calls } = recorder();
    await fetchMemberPostsRaw(client, "ACoAAB", 5);
    expect(calls[0]).toMatchObject({
      method: "GET",
      url: "https://www.linkedin.com/voyager/api/identity/profileUpdatesV2",
      params: { q: "memberShareFeed", count: "5", profileUrn: "urn:li:fsd_profile:ACoAAB" },
    });
  });

  it("finds the activity id in a URN, a feed URL or on its own", () => {
    expect(activityIdOf(`urn:li:activity:${ACTIVITY}`)).toBe(ACTIVITY);
    expect(
      activityIdOf(`https://www.linkedin.com/feed/update/urn%3Ali%3Aactivity%3A${ACTIVITY}/`)
    ).toBe(ACTIVITY);
    expect(activityIdOf(ACTIVITY)).toBe(ACTIVITY);
    expect(activityIdOf("hello")).toBeNull();
  });
});

describe("invitations", () => {
  it("reads who invited you, with the secret an answer needs", () => {
    const raw = {
      included: [
        {
          entityUrn: "urn:li:fs_relInvitation:6912",
          sharedSecret: "s3cr3t",
          sentTime: 1797000000000,
          message: "Met at the meetup",
          invitationType: "CONNECTION",
          "*fromMember": "urn:li:fs_miniProfile:ACoAAB",
        },
        {
          entityUrn: "urn:li:fs_miniProfile:ACoAAB",
          firstName: "Jane",
          lastName: "Roe",
          occupation: "CTO at Example",
          publicIdentifier: "janeroe",
        },
      ],
    };
    expect(parseInvitations(raw, "received")).toEqual([
      {
        id: "6912",
        sharedSecret: "s3cr3t",
        direction: "received",
        sentAt: 1797000000000,
        message: "Met at the meetup",
        firstName: "Jane",
        lastName: "Roe",
        headline: "CTO at Example",
        publicIdentifier: "janeroe",
        profileUrn: "urn:li:fs_miniProfile:ACoAAB",
        kind: "CONNECTION",
      },
    ]);
  });

  it("answers with the invitation's id and secret", async () => {
    const { client, calls } = recorder();
    await respondToInvitation(client, "6912", "s3cr3t", "accept");
    expect(calls[0]).toMatchObject({
      method: "POST",
      url: "https://www.linkedin.com/voyager/api/relationships/invitations/6912",
      params: { action: "accept" },
      data: { invitationId: "6912", invitationSharedSecret: "s3cr3t", isGenericInvitation: false },
    });
  });
});

describe("publishing and engaging", () => {
  it("publishes a text post and returns its share URN", async () => {
    const { client, calls } = recorder();
    const result = await createPost(client, "Hello", "connections");
    expect(calls[0]).toMatchObject({
      method: "POST",
      url: "https://www.linkedin.com/voyager/api/contentcreation/normShares",
      data: {
        visibleToConnectionsOnly: true,
        commentaryV2: { text: "Hello" },
        postState: "PUBLISHED",
      },
    });
    expect(result.shareUrn).toBe("urn:li:share:7406000000000000001");
  });

  it("comments and reacts on the activity", async () => {
    const { client, calls } = recorder();
    await commentOnPost(client, ACTIVITY, "Nice");
    await reactToPost(client, ACTIVITY, "PRAISE");
    expect(calls[0]).toMatchObject({
      params: { action: "create" },
      data: { updateId: `activity:${ACTIVITY}` },
    });
    expect(calls[1]).toMatchObject({
      url: "https://www.linkedin.com/voyager/api/voyagerSocialDashReactions",
      params: { threadUrn: `urn:li:activity:${ACTIVITY}` },
      data: { reactionType: "PRAISE" },
    });
  });
});
