import type { GeneratorStatus } from "@/lib/generator/catalog";

// The bookkeeping of the steady-traffic generators (scenarios.ts), kept apart
// from the SDK calls so it can be tested on its own: what one shopper's chat
// or search came to, when to give up, and what the Cmd+K panel says.

// What became of one shopper's evaluation of the config:
// - served, by the variation with this key, which then sent its run;
// - excluded: the config is on, but targeting gives this shopper its
//   disabled variation (a rule for developers only, say), so the next
//   shopper may well be served;
// - off: the config is switched off, or could not be evaluated at all,
//   which no other shopper will get round.
export type SteadyOutcome = { variation: string } | "excluded" | "off";

// Evaluations in a row that find the config off before the generator stops.
// Exclusions never count: one shopper in a hundred being served is still
// traffic worth sending.
export const OFF_IN_A_ROW_LIMIT = 20;

// How often the panel gets the breakdown by variation; the count goes on
// every one, so a stop by hand leaves it right.
const BREAKDOWN_EVERY = 10;

export class SteadyRun {
  sent = 0;
  readonly byVariation = new Map<string, number>();
  private offInARow = 0;
  private paused = false;
  private readonly name: string;
  private readonly noun: string;

  // Fields set by hand rather than as parameter properties, which Node's
  // type stripping, and so the tests, cannot run.
  constructor(name: string, noun: string) {
    this.name = name;
    this.noun = noun;
  }

  said() {
    return [...this.byVariation]
      .sort((a, b) => b[1] - a[1])
      .map(([variation, count]) => `${count.toLocaleString()} on ${variation}`)
      .join(", ");
  }

  // While a rollout runs on the config.
  pause(): Partial<GeneratorStatus> {
    this.paused = true;
    return {
      state: "waiting",
      detail: `Paused while a guarded rollout runs on the ${this.name}. Its own generator sends its traffic.`,
    };
  }

  // The panel's update after one evaluation, and a reason to stop if there
  // is one. The first send after a pause says so straight away, rather than
  // leaving the panel on "paused" until the next breakdown.
  record(outcome: SteadyOutcome): { patch: Partial<GeneratorStatus>; stop?: string } {
    const resumed = this.paused;
    this.paused = false;

    if (outcome === "off") {
      this.offInARow += 1;
      if (this.offInARow >= OFF_IN_A_ROW_LIMIT) {
        return {
          patch: { sent: this.sent },
          stop: `The ${this.name} is switched off, so there is nothing to monitor. ${this.said()}`.trim(),
        };
      }
    } else {
      this.offInARow = 0;
    }
    if (typeof outcome === "object") {
      this.sent += 1;
      this.byVariation.set(outcome.variation, (this.byVariation.get(outcome.variation) ?? 0) + 1);
    }

    const full = resumed || typeof outcome !== "object" || this.sent % BREAKDOWN_EVERY === 0;
    return {
      patch: full
        ? { state: "running", sent: this.sent, detail: `${this.noun}: ${this.said() || "none yet"}.` }
        : { sent: this.sent },
    };
  }
}

// Kept on globalThis, as runner.ts keeps the generators, so a dev-server
// reload that resets this module cannot reset the gap too.
const scope = globalThis as typeof globalThis & {
  __togglewearSteadyFailures?: Map<string, number>;
};

// Whether a made-up failure may be sent now, for a metric a trigger counts:
// at most one per gap, across stops, restarts and reloads. Taking the slot
// starts the gap.
export function takeFailureSlot(key: string, gapMs: number, now = Date.now()) {
  const last = (scope.__togglewearSteadyFailures ??= new Map()).get(key);
  if (last !== undefined && now - last < gapMs) return false;
  scope.__togglewearSteadyFailures.set(key, now);
  return true;
}
