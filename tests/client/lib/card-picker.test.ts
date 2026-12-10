import { describe, it, expect } from "vitest";
import { recommendCard } from "../../../src/client/lib/card-picker.js";
import type { CardWithPerks, PerkWithStatus } from "../../../src/client/api/types.js";

function perk(over: Partial<PerkWithStatus>): PerkWithStatus {
  return {
    id: Math.random().toString(36),
    cardId: "c",
    name: "Perk",
    kind: "statement_credit",
    valueCents: null,
    multiplier: null,
    category: null,
    cadence: "annual",
    resetMonthDay: null,
    usedAt: null,
    usedThisPeriod: false,
    ...over,
  };
}

function card(id: string, over: Partial<CardWithPerks> = {}): CardWithPerks {
  return {
    id,
    name: id,
    issuer: null,
    pointsProgram: null,
    pointsBalance: null,
    balanceUpdatedAt: null,
    rentalCdw: null,
    tripDelayTerms: null,
    baggageTerms: null,
    benefitsPhone: null,
    perks: [],
    unspentCents: 0,
    ...over,
  };
}

const RESERVE = card("Sapphire Reserve", {
  rentalCdw: "primary",
  tripDelayTerms: "$500 after 6h",
  perks: [
    perk({ kind: "multiplier", multiplier: 3, category: "travel" }),
    perk({ name: "Travel credit", valueCents: 30_000 }),
  ],
});
const AIRLINE = card("Delta Reserve", {
  baggageTerms: "Delayed bags",
  perks: [perk({ kind: "multiplier", multiplier: 5, category: "Delta flights" })],
});
const CASHBACK = card("Cash card", {
  perks: [perk({ kind: "multiplier", multiplier: 2, category: "groceries" })],
});

describe("recommendCard", () => {
  it("prefers the strongest matching multiplier plus protections for a flight", () => {
    const rec = recommendCard("flight", [RESERVE, AIRLINE, CASHBACK]);
    // Reserve: 3 + 1 (credit) + 0.5 (delay) = 4.5; Delta: 5 + 0.25 = 5.25.
    expect(rec?.card.name).toBe("Delta Reserve");
    expect(rec?.reasons).toEqual(["5× on Delta flights", "Baggage protection"]);
  });

  it("weighs primary rental CDW and unspent credits for a car", () => {
    const rec = recommendCard("car", [RESERVE, AIRLINE, CASHBACK]);
    expect(rec?.card.name).toBe("Sapphire Reserve");
    expect(rec?.reasons).toEqual([
      "3× on travel",
      "$300.00 Travel credit unspent",
      "Primary rental CDW",
    ]);
  });

  it("ignores a credit already used this period", () => {
    const used = card("Used", {
      perks: [perk({ name: "Hotel credit", valueCents: 20_000, usedThisPeriod: true })],
    });
    expect(recommendCard("lodging", [used])).toBeNull();
  });

  it("counts a free night only for a stay", () => {
    const hotel = card("Hotel card", {
      perks: [perk({ kind: "free_night", name: "Anniversary night" })],
    });
    expect(recommendCard("lodging", [hotel])?.reasons).toEqual(["Anniversary night unspent"]);
    expect(recommendCard("flight", [hotel])).toBeNull();
  });

  it("offers nothing when no card has any evidence", () => {
    expect(recommendCard("activity", [CASHBACK])).toBeNull();
    expect(recommendCard("flight", [])).toBeNull();
  });
});
