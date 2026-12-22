import { type ServedBy } from "@/lib/swagAssistant";

// The Smart Search AI Config's key. The search panel asks /api/smart-search
// for picks, and the config's adaptive trigger moves it to its fallback
// model when the custom event below climbs.
export const SMART_SEARCH_KEY = "smart-search";
export const SMART_SEARCH_FAILED_KEY = "smart-search-failed";

export type SmartSearchPick = {
  slug: string;
  // Left out when the model gave none, rather than shown empty.
  reason?: string;
};

// What /api/smart-search sends back. Null picks mean the config is off or
// LaunchDarkly is unreachable, and the panel shows no row at all. An empty
// list is the model finding nothing that fits, which also shows no row.
export type SmartSearchReply = {
  picks: SmartSearchPick[] | null;
  servedBy?: ServedBy;
};

// The picks a shopper opened this visit, so an add from the product page a
// pick led to counts as taking the pick, as an add from the Swag
// Assistant's recommendation does. Kept in sessionStorage because the
// search panel closes on the way to the page; a new tab or visit starts
// with none. An add uses the credit up, so adding the same product again
// later is an ordinary add.
const PICKS_OPENED_KEY = "togglewear:smart-search-picks-opened";

type OpenedPick = { slug: string; model: string };

function openedPicks(): OpenedPick[] {
  try {
    const parsed = JSON.parse(window.sessionStorage.getItem(PICKS_OPENED_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((p) => typeof p?.slug === "string") : [];
  } catch {
    return [];
  }
}

function saveOpenedPicks(picks: OpenedPick[]) {
  try {
    window.sessionStorage.setItem(PICKS_OPENED_KEY, JSON.stringify(picks));
  } catch {
    // Storage full or blocked: the product-page credit is lost, nothing else.
  }
}

export function rememberPickOpened(slug: string, model: string) {
  saveOpenedPicks([...openedPicks().filter((p) => p.slug !== slug), { slug, model }]);
}

// The opened pick for this product, removed as it is returned, or null.
export function takeOpenedPick(slug: string): OpenedPick | null {
  const picks = openedPicks();
  const pick = picks.find((p) => p.slug === slug) ?? null;
  if (pick) saveOpenedPicks(picks.filter((p) => p.slug !== slug));
  return pick;
}
