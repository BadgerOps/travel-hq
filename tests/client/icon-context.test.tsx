import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { IconContext, Printer } from "@phosphor-icons/react";
import { Cards } from "../../src/client/pages/Cards.js";
import { TravelPacketTab } from "../../src/client/trip/TravelPacketTab.js";
import { InviteLanding } from "../../src/client/components/InviteLanding.js";
import { IdentityProvider } from "../../src/client/api/identity.js";
import type { Identity } from "../../src/client/api/types.js";

const ICON_DEFAULTS = { "aria-hidden": true, focusable: "false" } as const;

const OWNER: Identity = {
  userId: "u1",
  email: "owner@example.com",
  householdId: "h1",
  role: "owner",
};

describe("Global Phosphor IconContext defaults", () => {
  it("marks decorative Phosphor SVGs in Cards and TravelPacketTab as aria-hidden and non-focusable", async () => {
    const cardsApi = {
      cards: {
        list: vi.fn(async () => []),
      },
    };
    const identityApi = { me: vi.fn(async () => OWNER) };
    const { container: cardsContainer } = render(
      <IconContext.Provider value={ICON_DEFAULTS}>
        <IdentityProvider api={identityApi as never}>
          <Cards api={cardsApi as never} />
        </IdentityProvider>
      </IconContext.Provider>,
    );

    await screen.findByRole("button", { name: /Add card/i });
    const cardSvgs = cardsContainer.querySelectorAll("svg");
    expect(cardSvgs.length).toBeGreaterThan(0);
    for (const svg of cardSvgs) {
      expect(svg).toHaveAttribute("aria-hidden", "true");
      expect(svg).toHaveAttribute("focusable", "false");
    }

    const { container: packetContainer } = render(
      <IconContext.Provider value={ICON_DEFAULTS}>
        <TravelPacketTab
          trip={{
            id: "t1",
            title: "Glacier",
            destination: "West Glacier, MT",
            startsOn: "2026-10-09",
            endsOn: "2026-10-12",
            status: "planning",
            notes: null,
            photoUrl: null,
          }}
          bookings={[]}
          travelers={[]}
          people={[]}
          cards={[]}
          today="2026-10-01"
        />
      </IconContext.Provider>,
    );

    const printBtn = screen.getByRole("button", { name: /Print \/ save as PDF/i });
    const printSvg = printBtn.querySelector("svg");
    expect(printSvg).not.toBeNull();
    expect(printSvg).toHaveAttribute("aria-hidden", "true");
    expect(printSvg).toHaveAttribute("focusable", "false");
    expect(packetContainer.querySelectorAll('svg:not([aria-hidden="true"])')).toHaveLength(0);
  });

  it("wraps InviteLanding without exposing decorative SVGs and allows local aria-hidden overrides", () => {
    const { container } = render(
      <IconContext.Provider value={ICON_DEFAULTS}>
        <InviteLanding token="tok-1" />
        <Printer size={16} aria-hidden={false} aria-label="Print status" />
      </IconContext.Provider>,
    );

    const overrideIcon = container.querySelector('svg[aria-label="Print status"]');
    expect(overrideIcon).toHaveAttribute("aria-hidden", "false");
    expect(overrideIcon).toHaveAttribute("focusable", "false");
  });
});
