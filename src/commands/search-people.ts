/**
 * allman search-people — find people on LinkedIn by keywords, title and facets, as linkedin.com's people search does.
 *
 * Usage:
 *   allman search-people "fintech" --title "Head of Sales" --geo 101165590 --network S,O -n 25 --json
 *
 * Read-only: one page load per 10 results, paced like a person paging through. Results carry the slug, so they go
 * straight to `allman connect <slug>` or `allman send <slug>`.
 */

import {
  type NetworkDepth,
  PAGE_SIZE,
  type PeopleSearchCard,
  type PeopleSearchFilters,
  searchPeoplePage,
} from "../linkedin/api/endpoints/people-search-page.js";
import { loadSession } from "../linkedin/api/session.js";
import { resolveStorePath, Store } from "../store/index.js";
import * as output from "../utils/output.js";
import { DEFAULT_PAGE_DELAY, randomPageSleep } from "../utils/random-delay.js";

export interface SearchPeopleOptions {
  account?: string;
  store?: string;
  json?: boolean;
  limit?: number;
  page?: number;
  title?: string;
  company?: string;
  industry?: string;
  school?: string;
  geo?: string;
  network?: string;
}

const MAX = 50;

const list = (v?: string) =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

export function filtersOf(
  keywords: string | undefined,
  o: SearchPeopleOptions
): PeopleSearchFilters {
  return {
    keywords: keywords?.trim() || undefined,
    title: o.title?.trim() || undefined,
    company: list(o.company),
    industry: list(o.industry),
    school: list(o.school),
    geo: list(o.geo),
    network: list(o.network?.toUpperCase()) as NetworkDepth[],
  };
}

export function hasCriteria(f: PeopleSearchFilters): boolean {
  return Boolean(
    f.keywords ||
      f.title ||
      f.company?.length ||
      f.industry?.length ||
      f.school?.length ||
      f.geo?.length
  );
}

export async function searchPeopleCommand(
  keywords: string | undefined,
  options: SearchPeopleOptions
): Promise<void> {
  const filters = filtersOf(keywords, options);
  if (!hasCriteria(filters)) {
    output.error(
      "Say what to search for: keywords, --title, --company, --industry, --school or --geo.",
      1
    );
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

  const limit = Math.min(Math.max(options.limit ?? PAGE_SIZE, 1), MAX);
  let page = Math.max(options.page ?? 1, 1);
  const results: PeopleSearchCard[] = [];
  const seen = new Set<string>();
  let more = true;
  let limited = false;
  while (results.length < limit) {
    let cards: PeopleSearchCard[];
    try {
      ({ cards, limited } = await searchPeoplePage(session.apiClient, filters, page));
    } catch (err) {
      output.error(`Search failed: ${(err as Error).message}`, 1);
      return;
    }
    const fresh = cards.filter((c) => !seen.has(c.slug));
    for (const c of fresh) {
      if (results.length >= limit) break;
      seen.add(c.slug);
      results.push(c);
    }
    page += 1;
    if (limited || cards.length < PAGE_SIZE || fresh.length === 0) {
      more = false;
      break;
    }
    if (results.length < limit) await randomPageSleep(DEFAULT_PAGE_DELAY);
  }

  if (options.json) {
    output.setJsonMode(true);
    output.printData({ results, nextPage: more ? page : null, limited });
    return;
  }
  if (limited) {
    output.warn(
      "LinkedIn's monthly search limit for this account is reached: it hides the rest (Premium or Sales Navigator lifts it)."
    );
  }
  if (results.length === 0) {
    output.info("No one found.");
    return;
  }
  for (const r of results) {
    output.info(
      `${r.name ?? "?"} (${r.degree ?? "?"}) — ${r.headline ?? ""} · ${r.location ?? ""} [${r.slug}]`
    );
  }
  output.success(`${results.length} people`);
}
