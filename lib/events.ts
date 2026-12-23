import { useCallback } from "react";
import { useLDClient } from "launchdarkly-react-client-sdk";

// What a shopper does, as LaunchDarkly custom events. These are what
// experiment metrics count: a metric is created against an event key, so the
// keys here have to match the event_key of the metrics in demo_resources.py,
// and the ones results_generator.py sends to fill in experiment results.
//
// One event per action rather than one per page: "added to cart" is the same
// action whichever page it happens on, and an experiment wants to count it
// once however the shopper got there.
export const EVENTS = {
  productViewed: "product-viewed",
  addToCart: "add-to-cart",
  // The exception to one event per action, because flag 09's experiment has
  // to tell an add from its own three slots apart from any other add, and a
  // metric counts an event key, not what the event's data says. An add from
  // the slots sends both this and add-to-cart, so the funnel still sees it.
  upsellAdded: "upsell-added",
  // The same exception for the Personal Stylist's guarded rollout: the
  // product added in the size the stylist picked, or the stylist's pairing.
  stylistSuggestionAdded: "stylist-suggestion-added",
  // And for the Swag Assistant: a product it recommended, added from its
  // card in the chat or from the product page any time in the conversation
  // that recommended it, until Reset starts a new one. Its metric value is
  // what the cart charges for it, discounts applied and before tax, so the
  // same event backs a conversion metric and a revenue one, and an
  // experiment can ask whether Member Concierge earns what it costs.
  swagAssistantSuggestionAdded: "swag-assistant-suggestion-added",
  // Smart Search's outcomes, which smart-search-failed is not: a shopper
  // opening one of the "Picks for your search" products, and adding one to
  // the cart, from Add under the pick or from the product page the pick led
  // to. The add's metric value is what the cart charges for it, as the Swag
  // Assistant's is, so Llama and Sonnet can be weighed on what their picks
  // sell and not only on how often they fail.
  smartSearchPickClicked: "smart-search-pick-clicked",
  smartSearchPickAdded: "smart-search-pick-added",
  checkoutStarted: "checkout-started",
  // Carries the order total as its metric value, so a metric can measure
  // revenue per visitor rather than only whether an order happened.
  orderPlaced: "order-placed",
  // Copy Link on the account page's referral card, flag 11's metric.
  referralLinkCopied: "referral-link-copied",
} as const;

export type ShopperEvent = (typeof EVENTS)[keyof typeof EVENTS];

// Returns whether the event was handed to the client. The client is built
// after the first paint, so on a page someone lands on directly it can be
// missing for a moment; callers that fire on arrival use the answer to try
// again once it is there, rather than losing the event or sending it twice.
export function useTrack() {
  const client = useLDClient();

  return useCallback(
    (event: ShopperEvent, data?: Record<string, unknown>, value?: number) => {
      if (!client) return false;
      client.track(event, data, value);
      return true;
    },
    [client],
  );
}
