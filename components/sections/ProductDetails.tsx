import { useState } from "react";
import Image from "next/image";
import { useLDClient } from "launchdarkly-react-client-sdk";
import SectionPanel from "@/components/layout/SectionPanel";
import { useCart } from "@/components/cart/CartProvider";
import SizeGuideDialog, { SizeGuideBoundary } from "@/components/ui/SizeGuideDialog";
import StylistNote from "@/components/sections/StylistNote";
import ProductReviews from "@/components/sections/ProductReviews";
import { useSavedItems } from "@/components/account/SavedItemsProvider";
import { useSwagAssistant } from "@/components/ui/SwagAssistantProvider";
import {
  formatPrice,
  memberPriceUsd,
  type PricingVariant,
  type Product,
} from "@/lib/products";
import { sizeChartFor, type SizeChart } from "@/lib/sizeGuide";
import { CATALOG_FLAG, useStockBadge } from "@/lib/catalog";
import { EVENTS, useTrack } from "@/lib/events";
import { recordFlagError } from "@/lib/flagErrors";
import { itemPricePaid } from "@/lib/cart";
import { recommendedIn } from "@/lib/swagAssistant";
import { takeOpenedPick } from "@/lib/smartSearch";

class UnknownSkuError extends Error {
  name = "UnknownSkuError";
}

// The catalog's SKU for the size the shopper picked, which is what a cart
// line is reserved against. Keyed exactly as the picker labels the sizes,
// which is what v1 sends; flag 05's v2 lowercases the keys, so under v2
// there is no "M" here to find.
function skuFor(skus: Record<string, string>, slug: string, size: string) {
  const sku = skus[size];
  if (!sku) throw new UnknownSkuError(`No SKU for ${slug} in size ${size}`);
  return sku;
}

// Figma "product details" (70:1837 default, 70:1540 loyalty), which Jen
// annotated "personalized product details" in the file.
//
// Her two screens show different products, so almost everything that differs
// between them is product data. Only three things are actually persona-driven
// and they are handled here: the eyebrow label, the member price, and the
// Size Guide link.
//
// At 1440 the white panel uses 64px sides, 82px top, 100px bottom, a 64px
// column gap, and a fixed 610px details column with the gallery taking the
// rest. Below xl the two columns stack.
// flushBottom is the page's call rather than this component's, because it
// depends on what follows. A full-bleed black section below brings its own
// generous padding and the 10px inset would only double up; another panel
// below needs the inset to separate the two cards. On the product page the
// section in between is the recommendation row, and the panels would meet
// with no gap at all on any page without one unless this is decided per page.
//
// liveSizeChart and skus come from the catalog API once it answers. Until it
// does, the guide uses the chart worked out from the sizes the page was built
// with, and Add to Cart has no SKU to check, which is fine for a cart that
// only lives in the browser.
export default function ProductDetails({
  product,
  variant = "default",
  flushBottom = false,
  liveSizeChart,
  skus,
}: {
  product: Product;
  variant?: PricingVariant;
  flushBottom?: boolean;
  liveSizeChart?: SizeChart | null;
  skus?: Record<string, string>;
}) {
  const [size, setSize] = useState(product.defaultSize);
  // The Personal Stylist's size, once its note arrives. It is selected for
  // the shopper unless they have already chosen one themselves, which the
  // note arriving a few seconds later must not undo.
  const [stylistSize, setStylistSize] = useState<string>();
  const [sizeChosen, setSizeChosen] = useState(false);
  const [colorIndex, setColorIndex] = useState(0);
  const [guideOpen, setGuideOpen] = useState(false);
  const [guideFailed, setGuideFailed] = useState(false);
  const [addFailed, setAddFailed] = useState(false);
  const stockBadge = useStockBadge(product.slug);
  const { add, promo } = useCart();
  const client = useLDClient();
  const track = useTrack();
  const { messages } = useSwagAssistant();
  const { has, toggle: toggleSaved } = useSavedItems();
  const saved = has(product.slug);

  const isMember = variant === "loyaltyGold";
  const hasColors = (product.colors?.length ?? 0) > 1;

  // Jen draws the Size Guide link on her loyalty screen and not her default
  // one, which this used to follow. That only held while the link did
  // nothing: a size guide is not a membership perk, and hiding it meant a
  // non-member buying a hoodie had no way to check a measurement. So it now
  // follows the product rather than the persona, and appears wherever there
  // is a size to choose between — which still hides it on every one-size
  // item in the catalogue.
  const sizeChart = sizeChartFor(product.sizes);
  const guideChart = liveSizeChart ?? sizeChart;

  function addToCart() {
    try {
      const sku = skus ? skuFor(skus, product.slug, size) : undefined;
      add(product.slug, size);
      track(EVENTS.addToCart, { slug: product.slug, size, sku });
      if (size === stylistSize) {
        track(EVENTS.stylistSuggestionAdded, { slug: product.slug, size, kind: "size" });
      }
      // A shopper who clicked through from a Swag Assistant recommendation
      // and added it here took the assistant's advice as surely as one who
      // pressed Add in the chat, so it counts the same. The credit lasts for
      // the conversation, not for the panel being open: closing the panel to
      // see the page (on a phone it covers it) is part of following the
      // advice. Reset starts a new conversation and ends the credit.
      if (recommendedIn(messages, product.slug)) {
        track(
          EVENTS.swagAssistantSuggestionAdded,
          { slug: product.slug, size, source: "swag-assistant", path: "product-page" },
          itemPricePaid(product, size, variant, promo),
        );
      }
      // The same for a Smart Search pick the shopper opened this visit: the
      // first add of it here counts as adding the pick.
      const pick = takeOpenedPick(product.slug);
      if (pick) {
        track(
          EVENTS.smartSearchPickAdded,
          { slug: product.slug, size, model: pick.model, source: "smart-search", path: "product-page" },
          itemPricePaid(product, size, variant, promo),
        );
      }
      setAddFailed(false);
    } catch (err) {
      recordFlagError(client, CATALOG_FLAG, err as Error, "Add to cart failed", {
        component: "ProductDetails",
        "product.slug": product.slug,
        "product.size": size,
      });
      setAddFailed(true);
    }
  }

  return (
    <SectionPanel
      flushBottom={flushBottom}
      className="bg-grays-white flex flex-col gap-10 px-6 pb-16 pt-12 md:px-10 md:pb-20 md:pt-16 xl:flex-row xl:gap-16 xl:px-16 xl:pb-[100px] xl:pt-[82px]"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-6">
        {product.gallery.map((src, i) => (
          <div
            key={src}
            // The wells take the photos' own 620x880 shape rather than Jen's
            // 618x600, so the whole garment is visible. Her shorter well
            // forces a cover crop to discard a third of every frame, which
            // cuts heads off the model shots and zooms into the flat lays.
            // The tradeoff is a taller gallery — worth raising with her.
            //
            // The well colour is #e5e8e8, slightly lighter than her Gray 02
            // token. Kept literal so the panels match the file.
            className="relative aspect-[620/880] w-full shrink-0 overflow-hidden rounded-[4px] bg-[#e5e8e8]"
          >
            <Image
              src={src}
              alt={`${product.name}, view ${i + 1}`}
              fill
              priority={i === 0}
              sizes="(min-width: 1280px) 618px, 100vw"
              // contain rather than cover: identical while the photos match
              // the well, but it letterboxes instead of cropping if one ever
              // does not.
              className="object-contain"
            />
          </div>
        ))}
      </div>

      <div className="flex flex-col gap-10 xl:w-[610px] xl:shrink-0">
        <div className="flex flex-col gap-[35px]">
          <div className="flex items-center justify-between gap-4 text-small">
            <p className="font-sohne font-medium text-base-blue">
              {isMember ? "Members Only Swag Drop" : "Official Swag Drop"}
            </p>
            <p className="shrink-0 font-sohne text-grays-04">
              {stockBadge ?? product.badge}
            </p>
          </div>

          <h1 className="font-sora text-[32px] font-semibold leading-[1.05] tracking-[-1.6px] text-grays-ld-black md:text-h3">
            {product.name}
          </h1>

          {isMember ? (
            // Jen renders the member price in Base/Blue here, where the
            // homepage item block uses bold LD Black. Both are reproduced as
            // drawn rather than unified.
            <div className="flex items-start gap-[13px] font-sohne text-h6">
              <p className="text-grays-04 line-through">
                {formatPrice(product.priceUsd)}
              </p>
              <p className="font-medium text-base-blue">
                {formatPrice(memberPriceUsd(product.priceUsd))}
              </p>
            </div>
          ) : (
            <p className="font-sohne text-h6 font-medium text-grays-ld-black">
              {formatPrice(product.priceUsd)}
            </p>
          )}

          <div className="h-px w-full bg-grays-02" />
        </div>

        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-4">
            <p className="font-sohne text-small font-medium text-grays-ld-black">
              Select Size
            </p>
            {sizeChart && guideFailed && (
              <p className="shrink-0 font-sohne text-xsmall text-grays-04">
                Size guide unavailable
              </p>
            )}
            {sizeChart && !guideFailed && (
              <button
                type="button"
                onClick={() => setGuideOpen(true)}
                className="shrink-0 font-sohne text-xsmall text-grays-04 underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-grays-ld-black focus-visible:ring-offset-2"
              >
                Size Guide
              </button>
            )}
          </div>

          {guideOpen && guideChart && (
            <SizeGuideBoundary
              client={client}
              productSlug={product.slug}
              onError={() => {
                setGuideOpen(false);
                setGuideFailed(true);
              }}
            >
              <SizeGuideDialog
                productName={product.name}
                chart={guideChart}
                onClose={() => setGuideOpen(false)}
              />
            </SizeGuideBoundary>
          )}

          <div className="flex flex-wrap gap-2.5">
            {product.sizes.map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => {
                  setSize(s);
                  setSizeChosen(true);
                }}
                aria-pressed={s === size}
                className={`rounded-[2px] border px-5 py-3 font-sohne text-small font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-grays-ld-black focus-visible:ring-offset-2 ${
                  s === size
                    ? "border-grays-ld-black bg-grays-ld-black text-grays-white"
                    : "border-grays-02 text-grays-ld-black hover:border-grays-04"
                }`}
              >
                {s}
              </button>
            ))}
          </div>
          {stylistSize && (
            <p className="font-sohne text-xsmall text-grays-04">
              {stylistSize} is your stylist&apos;s pick
            </p>
          )}
        </div>

        {hasColors && (
          <div className="flex flex-col gap-3">
            <p className="font-sohne text-small font-medium text-grays-ld-black">
              Color
            </p>
            <div className="flex items-center gap-3">
              {product.colors?.map((c, i) => (
                <button
                  key={c.name}
                  type="button"
                  onClick={() => setColorIndex(i)}
                  aria-label={c.name}
                  aria-pressed={i === colorIndex}
                  // The selected swatch gains an LD Black ring, which Jen
                  // draws as a stroke outside the circle.
                  className={`size-7 rounded-full transition-shadow ${
                    i === colorIndex
                      ? "ring-1 ring-grays-ld-black ring-offset-2"
                      : ""
                  } focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-grays-04 focus-visible:ring-offset-2`}
                  style={{ background: c.swatch ?? c.hex }}
                />
              ))}
            </div>
          </div>
        )}

        <StylistNote
          slug={product.slug}
          variant={variant}
          onSize={(picked) => {
            setStylistSize(picked);
            if (!sizeChosen) setSize(picked);
          }}
        />

        <div className="flex flex-col gap-3">
          <button
            type="button"
            onClick={addToCart}
            className="w-full rounded-[2px] bg-grays-ld-black py-[18px] font-sohne text-large-medium font-medium text-grays-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-grays-ld-black focus-visible:ring-offset-2"
          >
            Add to Cart
          </button>
          {/* The same panel checkout shows when a payment fails. */}
          {addFailed && (
            <div
              role="alert"
              className="flex flex-col gap-1 rounded-[2px] border border-base-orange p-4"
            >
              <p className="font-sohne text-small font-medium text-grays-ld-black">
                We couldn&apos;t add this item to your cart
              </p>
              <p className="font-sohne text-xsmall text-grays-04">
                Please try again in a moment.
              </p>
            </div>
          )}
          {/* The same button saves and unsaves, so the label says which it
              will do next and aria-pressed carries the state. Saved gains the
              LD Black border Jen uses for a selected size, rather than a new
              colour. */}
          <button
            type="button"
            onClick={() => toggleSaved(product.slug)}
            aria-pressed={saved}
            className={`flex w-full items-center justify-center gap-2 rounded-[2px] border py-[18px] font-sohne text-large-medium font-medium text-grays-ld-black transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-grays-ld-black focus-visible:ring-offset-2 ${
              saved
                ? "border-grays-ld-black"
                : "border-grays-02 hover:border-grays-04"
            }`}
          >
            {saved && (
              <img
                src="/icons/check.svg"
                alt=""
                width={16}
                height={16}
                className="shrink-0 max-w-none"
              />
            )}
            {saved ? "Saved to Wishlist" : "Add to Wishlist"}
          </button>
        </div>

        <div className="flex flex-col gap-5 border-t border-grays-02 pt-6">
          <p className="font-sohne text-small font-medium text-grays-ld-black">
            Product Details
          </p>

          <div className="flex flex-col gap-6 font-sohne text-small text-grays-04">
            {product.detail.split("\n\n").map((para) => (
              <p key={para} className="whitespace-pre-line">
                {para}
              </p>
            ))}
            {product.features.map((f) => (
              <p key={f}>{`• ${f}`}</p>
            ))}
          </div>
        </div>

        <ProductReviews slug={product.slug} />
      </div>
    </SectionPanel>
  );
}
