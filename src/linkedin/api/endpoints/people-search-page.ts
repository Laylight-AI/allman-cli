/**
 * People search as linkedin.com's own people search page serves it.
 *
 * The people SRP is server-rendered now (flagship-web): the results come in the page itself, and the voyager
 * `voyagerSearchDashClusters` GraphQL answers an empty list. So this loads
 * `/search/results/people/?keywords=…&titleFreeText=…&geoUrn=["…"]&network=["S"]&page=N` with the session, as a
 * browser would, and reads each result card. The markup's class names are generated, so a card is read as its text
 * in order (name, degree, headline, location, "Current: …"), keyed by its profile link.
 */
import type { LinkedInApiClient } from "../client.js";

export type NetworkDepth = "F" | "S" | "O";

export interface PeopleSearchFilters {
  keywords?: string;
  /** Free-text title, e.g. "Head of Sales". */
  title?: string;
  /** Numeric company ids (current company). */
  company?: string[];
  /** Numeric industry ids. */
  industry?: string[];
  /** Numeric school ids. */
  school?: string[];
  /** Numeric geo ids, e.g. 101165590 for the United Kingdom. */
  geo?: string[];
  /** F = 1st, S = 2nd, O = 3rd+ degree. */
  network?: NetworkDepth[];
}

/** Over LinkedIn's monthly search limit for the account, later cards are "LinkedIn Member" with no profile link. */
export const SEARCH_LIMIT_RX = /reached your monthly (?:profile )?search limit/i;

export interface PeopleSearchCard {
  name: string | null;
  slug: string;
  /** The flagship profile id (`ACo…`), when the card names it. */
  profileId: string | null;
  degree: string | null;
  headline: string | null;
  location: string | null;
  /** "Current: Head of Sales at Acme", when LinkedIn shows it. */
  current: string | null;
}

export const PAGE_SIZE = 10;
const SEARCH_URL = "https://www.linkedin.com/search/results/people/";
const ID_RX = /^\d+$/;

/** The search page for these filters; `page` counts from 1. */
export function buildPeopleSearchUrl(filters: PeopleSearchFilters, page: number): string {
  const params = new URLSearchParams();
  if (filters.keywords?.trim()) params.set("keywords", filters.keywords.trim());
  if (filters.title?.trim()) params.set("titleFreeText", filters.title.trim());
  const ids = (key: string, values?: string[]) => {
    const kept = (values ?? []).map((v) => v.trim()).filter((v) => ID_RX.test(v));
    if (kept.length) params.set(key, JSON.stringify(kept));
  };
  ids("currentCompany", filters.company);
  ids("industry", filters.industry);
  ids("schoolFilter", filters.school);
  ids("geoUrn", filters.geo);
  const network = (filters.network ?? []).filter((n) => n === "F" || n === "S" || n === "O");
  if (network.length) params.set("network", JSON.stringify(network));
  params.set("origin", "FACETED_SEARCH");
  if (page > 1) params.set("page", String(page));
  return `${SEARCH_URL}?${params.toString()}`;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#39": "'",
  apos: "'",
  nbsp: " ",
};

function decode(text: string): string {
  return text
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
      if (ENTITIES[e]) return ENTITIES[e];
      if (e[0] === "#")
        return String.fromCodePoint(
          e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
        );
      return m;
    })
    .replace(/\s+/g, " ")
    .trim();
}

/** A card's text pieces in order: the text inside each block (p/div), with inline markup joined back up. */
function pieces(html: string): string[] {
  const text = html
    .replace(/<svg[\s\S]*?<\/svg>/gi, "")
    .replace(/<(script|style|figure)[\s\S]*?<\/\1>/gi, "")
    .replace(/<\/?(div|p|li|hr|br|ul|section|button|h\d)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return text
    .split("\n")
    .map(decode)
    .filter((t) => t.length > 0 && !t.startsWith("<")); // a tag cut off where the card ends
}

const DEGREE_RX = /^(?:•\s*)?(1st|2nd|3rd\+?)$/;
const ACTIONS = new Set(["Connect", "Follow", "Message", "Pending", "Following"]);

/** Pure parser over the search page's HTML — exposed for unit tests. */
export function parsePeopleSearchPage(html: string): PeopleSearchCard[] {
  const cards: PeopleSearchCard[] = [];
  const seen = new Set<string>();
  for (const part of html.split(/role="listitem"/).slice(1)) {
    const chunk = part.slice(part.indexOf(">") + 1); // past the rest of the listitem's own tag
    const slug = /href="https:\/\/www\.linkedin\.com\/in\/([^/"?#]+)\/?["?]/.exec(chunk)?.[1];
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const profileId = /SearchResultssnippet_(ACo[A-Za-z0-9_-]+)/.exec(chunk)?.[1] ?? null;
    const texts = pieces(chunk);
    let name: string | null = null;
    let degree: string | null = null;
    const rest: string[] = [];
    let current: string | null = null;
    for (const raw of texts) {
      // The name and its degree badge can share a line: "Hannah Moerdyk • 2nd".
      const joined = /^(.*?)\s*•\s*(1st|2nd|3rd\+?)$/.exec(raw);
      const t: string = joined ? (joined[1] ?? "") : raw;
      if (joined && !degree) degree = joined[2] ?? null;
      const badge = DEGREE_RX.exec(t);
      if (badge) {
        degree ??= badge[1] ?? null;
        continue;
      }
      if (!t || ACTIONS.has(t) || t === name) continue; // the name is repeated beside its degree badge
      if (/^Current:\s*/i.test(t)) {
        current ??= t.replace(/^Current:\s*/i, "");
        continue;
      }
      if (!name) {
        name = t;
        continue;
      }
      if (/followers?$|mutual connections?$|is a mutual connection$|^·|^Visit my website$/i.test(t))
        continue;
      rest.push(t);
    }
    cards.push({
      name,
      slug: decodeURIComponent(slug).toLowerCase(),
      profileId,
      degree,
      headline: rest[0] ?? null,
      location: rest[1] ?? null,
      current,
    });
  }
  return cards;
}

/** One page of results, read as a browser loads it; `limited` once LinkedIn hides the rest behind its search limit. */
export async function searchPeoplePage(
  client: LinkedInApiClient,
  filters: PeopleSearchFilters,
  page: number
): Promise<{ cards: PeopleSearchCard[]; limited: boolean }> {
  const html = await client.request<unknown>({
    method: "GET",
    url: buildPeopleSearchUrl(filters, page),
    headers: {
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "sec-fetch-dest": "document",
      "sec-fetch-mode": "navigate",
      "sec-fetch-site": "same-origin",
      "upgrade-insecure-requests": "1",
    },
    timeout: 45_000,
  });
  if (typeof html !== "string")
    throw new Error("LinkedIn's search page did not come back as a page");
  if (process.env.ALLMAN_DUMP_SEARCH) {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(process.env.ALLMAN_DUMP_SEARCH, html);
  }
  return { cards: parsePeopleSearchPage(html), limited: SEARCH_LIMIT_RX.test(html) };
}
