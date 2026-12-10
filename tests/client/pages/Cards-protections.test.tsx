import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Cards } from "../../../src/client/pages/Cards.js";
import { CardForm } from "../../../src/client/cards/CardForm.js";

const CARD = {
  id: "c1",
  name: "Sapphire Reserve",
  issuer: "Chase",
  pointsProgram: null,
  pointsBalance: null,
  balanceUpdatedAt: null,
  rentalCdw: "primary" as const,
  tripDelayTerms: "$500 per ticket after 6 hours",
  baggageTerms: null,
  benefitsPhone: "+1 (800) 555-0100",
  perks: [],
  unspentCents: 0,
};

describe("Cards — travel protections", () => {
  it("lists the recorded protections and a dialable benefits hotline on the tile", async () => {
    const api = { cards: { list: vi.fn(async () => [CARD]) } };
    render(<Cards api={api as never} />);
    const list = await screen.findByLabelText("Sapphire Reserve travel protections");
    expect(within(list).getByText("Primary rental CDW")).toBeInTheDocument();
    expect(within(list).getByText("$500 per ticket after 6 hours")).toBeInTheDocument();
    expect(within(list).queryByText("Baggage")).not.toBeInTheDocument();
    expect(within(list).getByRole("link", { name: "+1 (800) 555-0100" })).toHaveAttribute(
      "href",
      "tel:+18005550100",
    );
    // The mockup's purple callout, with its kicker and a mono hotline badge.
    const box = list.closest(".card-protections-box")!;
    expect(box).not.toBeNull();
    expect(within(box as HTMLElement).getByText("Travel Protections")).toHaveClass("card-kicker");
    expect(within(list).getByRole("link", { name: "+1 (800) 555-0100" })).toHaveClass(
      "card-protection-hotline",
    );
  });

  it("shows no protections block for a card nobody has filled in", async () => {
    const bare = { ...CARD, rentalCdw: null, tripDelayTerms: null, benefitsPhone: null };
    const api = { cards: { list: vi.fn(async () => [bare]) } };
    render(<Cards api={api as never} />);
    await screen.findByText("Sapphire Reserve");
    expect(screen.queryByLabelText("Sapphire Reserve travel protections")).not.toBeInTheDocument();
  });
});

describe("CardForm — travel protections", () => {
  it("creates a card with only the protections that were filled in", async () => {
    const create = vi.fn(async (input: Record<string, unknown>) => ({ ...CARD, ...input }));
    render(<CardForm api={{ cards: { create } } as never} onSaved={vi.fn()} onClose={vi.fn()} />);
    await userEvent.type(screen.getByLabelText("Card name"), "Venture X");
    fireEvent.change(screen.getByLabelText("Rental car CDW"), { target: { value: "secondary" } });
    await userEvent.type(screen.getByLabelText("Benefits hotline"), "+1 800 555 0199");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create.mock.calls[0]![0]).toEqual({
      name: "Venture X",
      rentalCdw: "secondary",
      benefitsPhone: "+1 800 555 0199",
    });
  });

  it("edits protections, clearing an emptied one with null", async () => {
    const update = vi.fn(async (_id: string, input: Record<string, unknown>) => ({
      ...CARD,
      ...input,
    }));
    render(
      <CardForm
        card={CARD}
        api={{ cards: { update } } as never}
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByLabelText("Rental car CDW")).toHaveValue("primary");
    await userEvent.clear(screen.getByLabelText("Trip delay coverage"));
    await userEvent.type(screen.getByLabelText("Baggage coverage"), "$100/day");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]![1]).toMatchObject({
      rentalCdw: "primary",
      tripDelayTerms: null,
      baggageTerms: "$100/day",
      benefitsPhone: "+1 (800) 555-0100",
    });
  });

  it("refuses a benefits phone that is not a phone number", async () => {
    const create = vi.fn();
    render(<CardForm api={{ cards: { create } } as never} onSaved={vi.fn()} onClose={vi.fn()} />);
    await userEvent.type(screen.getByLabelText("Card name"), "X");
    await userEvent.type(screen.getByLabelText("Benefits hotline"), "call the bank");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Benefits phone must be a phone number.",
    );
    expect(create).not.toHaveBeenCalled();
  });
});
