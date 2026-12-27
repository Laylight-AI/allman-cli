/** People search read from linkedin.com's own search page. Markup trimmed from a live result card; synthetic people. */
import { describe, expect, it } from "vitest";
import { filtersOf, hasCriteria } from "../../src/commands/search-people.js";
import {
  buildPeopleSearchUrl,
  parsePeopleSearchPage,
  SEARCH_LIMIT_RX,
} from "../../src/linkedin/api/endpoints/people-search-page.js";

const card = (slug: string, id: string, inner: string) =>
  `<div class="g1zkf6" role="listitem"><div class="g1zay3"><a class="g1zksv" href="https://www.linkedin.com/in/${slug}/" componentkey="c1">` +
  `${inner}<div class="g1zjh2" id="SearchResultssnippet_${id}"><p class="g1zjsn"><span>Current:<span> </span>` +
  `<span><strong class="g1zs9">Head</strong></span><span> </span>of<span> </span><span><strong>Sales</strong></span>` +
  `<span> </span>at Acme &amp; Co</span></p></div><div><p><span><span role="link">1,234&nbsp;followers</span></span></p></div></a></div></div>`;

const PAGE =
  "<html><body><main>" +
  card(
    "jane-roe-123",
    "ACoAAA0000000000000000000000000000000001",
    `<div class="g1za0f" id="n1">Jane Roe<span> </span><svg role="img" aria-label="Verified"><path d="m1"></path></svg></div>` +
      `<figure aria-hidden="true"><img src="x"></figure><div><p>• 2nd</p></div><div><p>Head of Sales | SaaS</p></div>` +
      `<div><p>London, England, United Kingdom</p></div><button>Connect</button>`
  ) +
  card(
    "sam-o%C3%A9",
    "ACoAAA0000000000000000000000000000000002",
    `<div>Sam Oé • 3rd+</div><div><p>VP Sales</p></div><div><p>Manchester</p></div><div><p>Ann &amp; Bo are mutual connections</p></div>`
  ) +
  `<div role="listitem"><a href="https://www.linkedin.com/company/acme/">Acme</a></div>` +
  "</main></body></html>";

describe("parsePeopleSearchPage", () => {
  it("reads each card's name, degree, headline, place and current role", () => {
    const [jane, sam] = parsePeopleSearchPage(PAGE);
    expect(jane).toEqual({
      name: "Jane Roe",
      slug: "jane-roe-123",
      profileId: "ACoAAA0000000000000000000000000000000001",
      degree: "2nd",
      headline: "Head of Sales | SaaS",
      location: "London, England, United Kingdom",
      current: "Head of Sales at Acme & Co",
    });
    expect(sam).toMatchObject({
      name: "Sam Oé",
      slug: "sam-oé",
      degree: "3rd+",
      headline: "VP Sales",
      location: "Manchester",
    });
  });
  it("leaves out the cards LinkedIn hides past its search limit", () => {
    const hidden = `<div role="listitem"><div><p>LinkedIn Member</p></div><div><p>Founder</p></div><button>View</button></div>`;
    expect(parsePeopleSearchPage(PAGE + hidden).map((c) => c.slug)).toEqual([
      "jane-roe-123",
      "sam-oé",
    ]);
    expect(SEARCH_LIMIT_RX.test("You’ve reached your monthly profile search limit.")).toBe(true);
  });
  it("reads a name repeated beside its badge once", () => {
    const twice = card(
      "ed-c",
      "ACoAAA0000000000000000000000000000000003",
      "<div>Ed C</div><div>Ed C • 2nd</div><div>CIO</div><div>Leeds</div>"
    );
    expect(parsePeopleSearchPage(twice)[0]).toMatchObject({
      name: "Ed C",
      degree: "2nd",
      headline: "CIO",
      location: "Leeds",
    });
  });
  it("skips cards that aren't people, and the same person twice", () => {
    expect(parsePeopleSearchPage(PAGE + PAGE)).toHaveLength(2);
    expect(parsePeopleSearchPage("<html>no results</html>")).toEqual([]);
  });
});

describe("buildPeopleSearchUrl", () => {
  it("uses the search page's own parameters", () => {
    const url = new URL(
      buildPeopleSearchUrl(
        {
          keywords: "fintech",
          title: "Head of Sales",
          geo: ["101165590"],
          network: ["S", "O"],
          company: ["Acme", "1035"],
        },
        2
      )
    );
    expect(url.pathname).toBe("/search/results/people/");
    expect(url.searchParams.get("keywords")).toBe("fintech");
    expect(url.searchParams.get("titleFreeText")).toBe("Head of Sales");
    expect(url.searchParams.get("geoUrn")).toBe('["101165590"]');
    expect(url.searchParams.get("network")).toBe('["S","O"]');
    expect(url.searchParams.get("currentCompany")).toBe('["1035"]');
    expect(url.searchParams.get("page")).toBe("2");
  });
  it("leaves out page 1 and empty filters", () => {
    const url = new URL(buildPeopleSearchUrl({ title: "CTO", network: ["X" as never] }, 1));
    expect([...url.searchParams.keys()].sort()).toEqual(["origin", "titleFreeText"]);
  });
});

describe("search-people options", () => {
  it("splits comma lists and needs something to search for", () => {
    const f = filtersOf(" ", { network: "s,o", geo: "1, 2" });
    expect(f.network).toEqual(["S", "O"]);
    expect(f.geo).toEqual(["1", "2"]);
    expect(hasCriteria(f)).toBe(true);
    expect(hasCriteria(filtersOf("", { network: "S" }))).toBe(false);
  });
});
