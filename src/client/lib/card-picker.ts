import type { CardWithPerks, PerkWithStatus } from "../api/types.js";
import { formatMoney } from "./money.js";

/**
 * The smart card picker hint (#89): which household card is the best one to
 * pay for a booking of this kind, and — the part that makes it trustworthy —
 * WHY, in words the person can check against the Cards page.
 *
 * Three kinds of evidence, all from data the household recorded itself:
 *
 *  - an earn multiplier whose category matches the booking (3× on travel,
 *    5× on flights);
 *  - an unspent credit this booking could use (a $300 travel credit, an
 *    airline fee credit, a free night for a stay);
 *  - travel protections that matter for this kind: primary rental CDW for a
 *    car, trip delay and baggage cover for a flight.
 *
 * A hint, never a decision: the dialog offers "Use this card" and leaves the
 * picker alone until someone presses it. Returns null when no card has any
 * evidence at all — "use whatever" is not advice worth a line of UI.
 */
export type CardRecommendation = {
  card: CardWithPerks;
  reasons: string[];
  score: number;
};

const KIND_KEYWORDS: Record<string, string[]> = {
  flight: ["flight", "flights", "airline", "airlines", "air", "airfare", "travel"],
  lodging: ["hotel", "hotels", "lodging", "stay", "stays", "travel"],
  car: ["car", "cars", "rental", "rentals", "travel"],
  activity: ["travel", "entertainment", "activities"],
  other: ["travel"],
};

const CREDIT_KINDS = new Set<PerkWithStatus["kind"]>([
  "statement_credit",
  "fee_offset",
  "free_night",
]);

function words(text: string | null): string[] {
  return (text ?? "")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
}

function matches(text: string | null, keywords: string[]): boolean {
  const ws = words(text);
  return keywords.some((k) => ws.includes(k));
}

export function recommendCard(kind: string, cards: CardWithPerks[]): CardRecommendation | null {
  const keywords = KIND_KEYWORDS[kind] ?? KIND_KEYWORDS.other!;
  let best: CardRecommendation | null = null;

  for (const card of cards) {
    const reasons: string[] = [];
    let score = 0;

    // The strongest matching multiplier; a "travel" category covers every kind.
    let multiplier: PerkWithStatus | null = null;
    for (const perk of card.perks) {
      if (perk.kind !== "multiplier" || perk.multiplier === null) continue;
      if (!matches(perk.category, keywords)) continue;
      if (!multiplier || (perk.multiplier ?? 0) > (multiplier.multiplier ?? 0)) multiplier = perk;
    }
    if (multiplier?.multiplier) {
      score += multiplier.multiplier;
      reasons.push(`${multiplier.multiplier}× on ${multiplier.category}`);
    }

    // Credits still unspent this period that this booking could absorb.
    for (const perk of card.perks) {
      if (!CREDIT_KINDS.has(perk.kind) || perk.usedThisPeriod) continue;
      const usable =
        (perk.kind === "free_night" && kind === "lodging") || matches(perk.name, keywords);
      if (!usable) continue;
      score += 1;
      reasons.push(
        perk.valueCents !== null
          ? `${formatMoney(perk.valueCents)} ${perk.name} unspent`
          : `${perk.name} unspent`,
      );
    }

    if (kind === "car") {
      if (card.rentalCdw === "primary") {
        score += 1.5;
        reasons.push("Primary rental CDW");
      } else if (card.rentalCdw === "secondary") {
        score += 0.5;
        reasons.push("Secondary rental CDW");
      }
    }
    if (kind === "flight" || kind === "lodging") {
      if (card.tripDelayTerms) {
        score += 0.5;
        reasons.push("Trip delay protection");
      }
    }
    if (kind === "flight" && card.baggageTerms) {
      score += 0.25;
      reasons.push("Baggage protection");
    }

    if (reasons.length === 0) continue;
    if (!best || score > best.score) best = { card, reasons, score };
  }
  return best;
}
