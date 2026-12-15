import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BookingDialog } from "../../../src/client/trip/BookingDialog.js";

/** Native date/time inputs: see the note in BookingDialog.test.tsx. */
function setField(label: string, value: string): void {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

const TRIP = {
  id: "t1",
  title: "Glacier",
  destination: null,
  startsOn: "2026-10-09",
  endsOn: "2026-10-12",
  status: "planning" as const,
  notes: null,
  photoUrl: null,
};

function card(id: string, name: string, over: Record<string, unknown> = {}) {
  return {
    id,
    name,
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

const RESERVE = card("c-reserve", "Sapphire Reserve", {
  rentalCdw: "primary",
  perks: [
    {
      id: "k1",
      cardId: "c-reserve",
      name: "Travel earn",
      kind: "multiplier",
      valueCents: null,
      multiplier: 3,
      category: "travel",
      cadence: "annual",
      resetMonthDay: null,
      usedAt: null,
      usedThisPeriod: false,
    },
  ],
});
const PLAIN = card("c-plain", "Plain card");

function makeApi(cards: unknown[] = [RESERVE, PLAIN]) {
  return {
    trips: {
      createBooking: vi.fn(async (_tripId: string, _body: Record<string, unknown>) => ({
        id: "b1",
      })),
    },
    bookings: {
      assignPerson: vi.fn(async () => undefined),
      unassignPerson: vi.fn(async () => undefined),
      update: vi.fn(async (_id: string, _patch: Record<string, unknown>) => ({ id: "b1" })),
    },
    cards: { list: vi.fn(async () => cards) },
    imports: { updateDraft: vi.fn(async (_id: string, _patch: Record<string, unknown>) => ({})) },
  };
}

const STAY = {
  id: "b1",
  tripId: "t1",
  sourceInboundEmailId: null,
  kind: "lodging",
  title: "Lake McDonald Lodge",
  location: null,
  startsAt: "2026-10-09T22:00:00.000Z",
  startsAtTz: "America/Denver",
  endsAt: null,
  endsAtTz: null,
  confirmationNumberMasked: null,
  costCents: null,
  pointsUsed: null,
  pointsProgram: null,
  status: "booked" as const,
  details: { propertyName: "Lake McDonald Lodge" },
  personIds: [],
  cancelBy: "2026-10-08T00:00:00.000Z",
  cancelByTz: "America/Denver",
  refundability: "refundable" as const,
  cancellationTerms: "Free cancellation until 6 PM two days before.",
  paidWithCardId: "c-plain",
};

describe("BookingDialog — cancellation and payment card", () => {
  it("creates a car booking with a deadline in the booking's zone and the suggested card when cardsEnabled is on", async () => {
    const api = makeApi();
    render(
      <BookingDialog
        trip={TRIP as never}
        people={[]}
        cardsEnabled
        api={api as never}
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole("radio", { name: "Car" }));
    await userEvent.type(screen.getByLabelText("Title"), "Glacier rental");
    await userEvent.type(screen.getByLabelText("Rental company"), "Hertz");
    setField("Start date", "2026-10-09");
    setField("Start time", "10:00");
    const tzInput = screen.getByLabelText("Timezone");
    await userEvent.click(tzInput);
    await userEvent.type(tzInput, "Denver");
    await userEvent.click(screen.getByRole("option", { name: /America\/Denver/ }));

    await userEvent.click(screen.getByRole("radio", { name: "Refundable" }));
    setField("Free cancellation until", "2026-10-07");
    setField("Deadline time (optional)", "18:00");
    await userEvent.type(screen.getByLabelText("Cancellation terms"), "Free until 6 PM.");

    // The hint recommends the card with primary CDW and a travel multiplier.
    const hint = await screen.findByTestId("card-hint");
    expect(hint).toHaveTextContent("Sapphire Reserve");
    expect(hint).toHaveTextContent("3× on travel · Primary rental CDW");
    await userEvent.click(screen.getByRole("button", { name: "Use this card" }));
    expect(screen.getByLabelText("Paid with")).toHaveValue("c-reserve");

    await userEvent.click(screen.getByRole("button", { name: "Save booking" }));
    await waitFor(() => expect(api.trips.createBooking).toHaveBeenCalledTimes(1));
    expect(api.trips.createBooking.mock.calls[0]![1]).toMatchObject({
      cancelBy: "2026-10-08T00:00:00.000Z",
      cancelByTz: "America/Denver",
      refundability: "refundable",
      cancellationTerms: "Free until 6 PM.",
      paidWithCardId: "c-reserve",
    });
  });

  it("sends nothing about cancellation or cards on a create that never touched them", async () => {
    const api = makeApi([]);
    render(
      <BookingDialog
        trip={TRIP as never}
        people={[]}
        api={api as never}
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole("radio", { name: "Other" }));
    await userEvent.type(screen.getByLabelText("Title"), "Picnic");
    await userEvent.click(screen.getByRole("button", { name: "Save booking" }));
    await waitFor(() => expect(api.trips.createBooking).toHaveBeenCalledTimes(1));
    const body = api.trips.createBooking.mock.calls[0]![1];
    for (const key of [
      "cancelBy",
      "cancelByTz",
      "refundability",
      "cancellationTerms",
      "paidWithCardId",
    ]) {
      expect(body).not.toHaveProperty(key);
    }
  });

  it("hides the payment card picker by default while keeping stored cards untouched on edit", async () => {
    const api = makeApi();
    render(
      <BookingDialog
        booking={STAY as never}
        people={[]}
        api={api as never}
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.queryByLabelText("Paid with")).not.toBeInTheDocument();
    expect(api.cards.list).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.bookings.update).toHaveBeenCalledTimes(1));
    expect(api.bookings.update.mock.calls[0]![1]).not.toHaveProperty("paidWithCardId");
  });

  it("seeds an edit from the stored facts and clears them on request", async () => {
    const api = makeApi();
    render(
      <BookingDialog
        booking={STAY as never}
        people={[]}
        cardsEnabled
        api={api as never}
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole("radio", { name: "Refundable" })).toBeChecked();
    expect(screen.getByLabelText("Free cancellation until")).toHaveValue("2026-10-07");
    expect(screen.getByLabelText("Deadline time (optional)")).toHaveValue("18:00");
    expect(await screen.findByLabelText("Paid with")).toHaveValue("c-plain");

    await userEvent.click(screen.getByRole("radio", { name: "Not recorded" }));
    setField("Free cancellation until", "");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.bookings.update).toHaveBeenCalledTimes(1));
    const patch = api.bookings.update.mock.calls[0]![1];
    expect(patch).toMatchObject({ cancelBy: null, cancelByTz: null, refundability: null });
    // The card did not change, so it is not re-sent.
    expect(patch).not.toHaveProperty("paidWithCardId");
  });

  it("unlinks the card only when someone chose to", async () => {
    const api = makeApi();
    render(
      <BookingDialog
        booking={STAY as never}
        people={[]}
        cardsEnabled
        api={api as never}
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const picker = await screen.findByLabelText("Paid with");
    await waitFor(() =>
      expect(screen.getByRole("option", { name: "Plain card" })).toBeInTheDocument(),
    );
    fireEvent.change(picker, { target: { value: "" } });
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.bookings.update).toHaveBeenCalledTimes(1));
    expect(api.bookings.update.mock.calls[0]![1]).toMatchObject({ paidWithCardId: null });
  });

  it("keeps a stored card it cannot list instead of silently clearing it", async () => {
    const api = makeApi();
    api.cards.list = vi.fn(async () => {
      throw new Error("403");
    });
    render(
      <BookingDialog
        booking={STAY as never}
        people={[]}
        cardsEnabled
        api={api as never}
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByLabelText("Paid with")).toHaveValue("c-plain");
    await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.bookings.update).toHaveBeenCalledTimes(1));
    expect(api.bookings.update.mock.calls[0]![1]).not.toHaveProperty("paidWithCardId");
  });

  it("asks for a zone when the deadline has none to borrow", async () => {
    const api = makeApi([]);
    render(
      <BookingDialog
        trip={TRIP as never}
        people={[]}
        api={api as never}
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole("radio", { name: "Other" }));
    await userEvent.type(screen.getByLabelText("Title"), "Picnic");
    setField("Free cancellation until", "2026-10-07");
    await userEvent.click(screen.getByRole("button", { name: "Save booking" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Pick a timezone for the cancellation deadline.",
    );
    expect(api.trips.createBooking).not.toHaveBeenCalled();
  });

  it("lets a reviewer correct an import's cancellation facts, with no card picker", async () => {
    const api = makeApi();
    const draft = {
      id: "d1",
      inboundEmailId: "m1",
      kind: "lodging",
      title: "Lake McDonald Lodge",
      location: null,
      startsAt: null,
      startsAtTz: null,
      endsAt: null,
      endsAtTz: null,
      confirmationNumber: null,
      costCents: null,
      details: { propertyName: "Lake McDonald Lodge" },
      travelerNames: [],
      travelerEmails: [],
      extractionSource: "ai",
      localStartsOn: null,
      localEndsOn: null,
      source: { from: "x", subject: null, receivedAt: "2026-09-01T00:00:00Z" },
      suggestedTrip: null,
      duplicates: [],
      cancelBy: null,
      cancelByTz: null,
      refundability: null,
      cancellationTerms: null,
    };
    render(
      <BookingDialog
        draft={draft as never}
        people={[]}
        api={api as never}
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.queryByLabelText("Paid with")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("radio", { name: "Non-refundable" }));
    await userEvent.click(screen.getByRole("button", { name: "Save import" }));
    await waitFor(() => expect(api.imports.updateDraft).toHaveBeenCalledTimes(1));
    expect(api.imports.updateDraft.mock.calls[0]![1]).toMatchObject({
      refundability: "non_refundable",
      cancelBy: null,
    });
    expect(api.cards.list).not.toHaveBeenCalled();
  });
});
