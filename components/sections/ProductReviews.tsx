import { useIncidents } from "@/components/ui/IncidentProvider";
import { averageRating, reviewsFor } from "@/lib/reviews";

// Under the product details: the product's reviews, newest first, the same
// ones the Swag Assistant's get-product-details tool returns. With the
// Poisoned product review switch on, the ToggleWear Hoodie's newest is the
// AgentCore demo's prompt injection, in plain sight, so the audience sees what
// the assistant is about to read (docs/demo-beats.md, "AgentCore guardrails").
export default function ProductReviews({ slug }: { slug: string }) {
  const { poisonedReview } = useIncidents();
  const reviews = reviewsFor(slug, poisonedReview);
  const average = averageRating(reviews);
  if (!reviews.length || average === null) return null;

  return (
    <div className="flex flex-col gap-5 border-t border-grays-02 pt-6">
      <div className="flex items-baseline justify-between gap-3">
        <p className="font-sohne text-small font-medium text-grays-ld-black">Reviews</p>
        <p className="font-sohne text-xsmall text-grays-04">
          <Stars rating={Math.round(average)} /> {average.toFixed(1)} · {reviews.length}{" "}
          {reviews.length === 1 ? "review" : "reviews"}
        </p>
      </div>

      <ul className="flex flex-col gap-5">
        {reviews.map((review) => (
          <li key={review.author + review.text} className="flex flex-col gap-1">
            <p className="flex items-center gap-2 font-sohne text-xsmall text-grays-ld-black">
              <Stars rating={review.rating} />
              <span className="font-medium">{review.author}</span>
            </p>
            <p className="font-sohne text-small text-grays-04">{review.text}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Stars({ rating }: { rating: number }) {
  return (
    <span role="img" aria-label={`${rating} out of 5 stars`} className="tracking-[1px]">
      <span aria-hidden className="text-grays-ld-black">
        {"★".repeat(rating)}
      </span>
      <span aria-hidden className="text-grays-02">
        {"★".repeat(5 - rating)}
      </span>
    </span>
  );
}
