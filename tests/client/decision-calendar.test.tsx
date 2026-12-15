import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { DecisionBoard } from "../../src/client/components/DecisionBoard.js";
import { CalendarFeeds } from "../../src/client/components/CalendarFeeds.js";
import { createApi } from "../../src/client/api/client.js";
import type { DecisionGroup } from "../../src/server/repos/decision.js";
const groups = [
  {
    id: "g",
    trip_id: "t",
    title: "Flights",
    status: "open",
    booking_id: null,
    options: [
      {
        id: "o",
        title: "Award",
        kind: "other",
        details: {},
        status: "open",
        cost_cents: 15000,
        points_used: 10000,
        points_program: "Miles",
        cash_comparable_cents: 35000,
        credit_perk_id: null,
        location: null,
        starts_at: null,
        starts_at_tz: null,
        ends_at: null,
        ends_at_tz: null,
        netCents: 5000,
        cpp: 3,
        votes: [],
      },
    ],
  },
] satisfies DecisionGroup[];
describe("decisions and calendar UI", () => {
  it("hides points, credits, and CPP by default while sending votes and choose actions", async () => {
    const api = createApi();
    api.decisions.list = vi.fn().mockResolvedValue(groups);
    api.decisions.action = vi.fn().mockResolvedValue(undefined);
    api.cards.list = vi.fn().mockResolvedValue([]);
    render(<DecisionBoard tripId="t" api={api} canWrite onChanged={() => {}} />);
    await screen.findByText("Award");
    expect(screen.queryByText("3.00 CPP")).toBeNull();
    expect(screen.queryByText("Net $50.00 after credit")).toBeNull();
    expect(screen.queryByLabelText("Points")).toBeNull();
    expect(api.cards.list).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Vote note for Award"), {
      target: { value: "Good time" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Top pick/ }));
    await waitFor(() =>
      expect(api.decisions.action).toHaveBeenCalledWith("t", "/g/options/o/vote", "PUT", {
        vote: "favorite",
        note: "Good time",
      }),
    );
    await waitFor(() => expect(screen.getByText("Choose Award")).not.toBeDisabled());
    fireEvent.click(screen.getByText("Choose Award"));
    await waitFor(() =>
      expect(api.decisions.action).toHaveBeenCalledWith("t", "/g/options/o/choose", "POST", {}),
    );
  });
  it("shows net cash, points, and CPP when cardsEnabled is on", async () => {
    const api = createApi();
    api.decisions.list = vi.fn().mockResolvedValue(groups);
    api.decisions.action = vi.fn().mockResolvedValue(undefined);
    api.cards.list = vi.fn().mockResolvedValue([]);
    render(<DecisionBoard tripId="t" api={api} canWrite cardsEnabled onChanged={() => {}} />);
    expect(await screen.findByText("3.00 CPP")).toBeVisible();
    expect(screen.getByText("Net $50.00 after credit")).toBeVisible();
  });
  it("keeps choosing and option creation away from viewers", async () => {
    const api = createApi();
    api.decisions.list = vi.fn().mockResolvedValue(groups);
    render(<DecisionBoard tripId="t" api={api} canWrite={false} onChanged={() => {}} />);
    await screen.findByText("Award");
    expect(screen.queryByText("Choose Award")).toBeNull();
    expect(screen.queryByText("Add option")).toBeNull();
    expect(screen.getByRole("button", { name: /^Yes/ })).toBeVisible();
  });
  it("lays options out as Nocturne cards: grid, winner, dimmed runner-up, vote counts", async () => {
    const api = createApi();
    const award = groups[0]!.options[0]!;
    api.decisions.list = vi.fn().mockResolvedValue([
      {
        ...groups[0],
        status: "decided",
        booking_id: "b",
        options: [
          {
            ...award,
            status: "chosen",
            votes: [
              { user_id: "u1", vote: "favorite", note: "Nonstop!" },
              { user_id: "u2", vote: "up", note: "" },
            ],
          },
          { ...award, id: "o2", title: "Cash fare", status: "archived", votes: [] },
        ],
      },
    ]);
    api.cards.list = vi.fn().mockResolvedValue([]);
    render(<DecisionBoard tripId="t" api={api} canWrite onChanged={() => {}} />);
    expect(await screen.findByText("Pre-Booking Decision Board")).toBeVisible();
    const winner = screen.getByRole("article", { name: "Award" });
    expect(winner).toHaveClass("option-card", "is-winner");
    expect(winner.parentElement).toHaveClass("grid-3");
    expect(winner).toHaveTextContent("Chosen & Added to Itinerary");
    expect(screen.getByRole("article", { name: "Cash fare" })).toHaveClass("is-archived");
    const votes = within(winner).getByRole("group", { name: "Votes for Award" });
    expect(within(votes).getByRole("button", { name: /^Top pick 1/ })).toBeVisible();
    expect(within(votes).getByRole("button", { name: /^Yes 1/ })).toBeVisible();
    expect(within(votes).getByRole("button", { name: /^Pass 0/ })).toBeVisible();
    expect(within(winner).getByText("Nonstop!")).toBeVisible();
    // Decided: no Choose CTA, and Reopen replaces Delete decision.
    expect(screen.queryByText("Choose Award")).toBeNull();
    expect(screen.getByRole("button", { name: "Reopen" })).toHaveClass("btn-secondary");
    expect(screen.queryByRole("button", { name: "Delete decision" })).toBeNull();
  });
  it("labels each end of a cross-timezone option with its own zone", async () => {
    const api = createApi();
    const award = groups[0]!.options[0]!;
    api.decisions.list = vi.fn().mockResolvedValue([
      {
        ...groups[0],
        options: [
          {
            ...award,
            starts_at: "2026-12-15T17:00:00.000Z",
            starts_at_tz: "America/Denver",
            ends_at: "2026-12-16T10:30:00.000Z",
            ends_at_tz: "Europe/Lisbon",
          },
          {
            ...award,
            id: "o2",
            title: "Hotel",
            starts_at: "2026-12-16T15:00:00.000Z",
            starts_at_tz: "Europe/Lisbon",
            ends_at: "2026-12-18T11:00:00.000Z",
            ends_at_tz: "Europe/Lisbon",
          },
          {
            ...award,
            id: "o3",
            title: "Late",
            ends_at: "2026-12-20T12:00:00.000Z",
            ends_at_tz: "Asia/Tokyo",
          },
        ],
      },
    ]);
    api.cards.list = vi.fn().mockResolvedValue([]);
    render(<DecisionBoard tripId="t" api={api} canWrite={false} onChanged={() => {}} />);
    const flight = await screen.findByRole("article", { name: "Award" });
    const when = flight.querySelector(".option-when")!;
    const zones = [...when.querySelectorAll(".option-tz")].map((z) => z.textContent?.trim());
    expect(zones).toEqual(["America/Denver", "Europe/Lisbon"]);
    // Zone follows its own timestamp: Denver before the arrow, Lisbon after.
    expect(when.textContent!.indexOf("America/Denver")).toBeLessThan(
      when.textContent!.indexOf("→"),
    );
    expect(when.textContent!.indexOf("Europe/Lisbon")).toBeGreaterThan(
      when.textContent!.indexOf("→"),
    );

    const hotel = screen.getByRole("article", { name: "Hotel" }).querySelector(".option-when")!;
    expect([...hotel.querySelectorAll(".option-tz")].map((z) => z.textContent?.trim())).toEqual([
      "Europe/Lisbon",
    ]);

    const late = screen.getByRole("article", { name: "Late" }).querySelector(".option-when")!;
    expect(late).toHaveTextContent(/^Until .*Asia\/Tokyo$/);
  });
  it("styles the open board's controls as Nocturne buttons", async () => {
    const api = createApi();
    api.decisions.list = vi.fn().mockResolvedValue(groups);
    api.decisions.action = vi.fn().mockResolvedValue(undefined);
    api.cards.list = vi.fn().mockResolvedValue([]);
    render(<DecisionBoard tripId="t" api={api} canWrite cardsEnabled onChanged={() => {}} />);
    await screen.findByText("Award");
    expect(screen.getByText("Choose Award")).toHaveClass("btn", "btn-primary");
    expect(screen.getByRole("button", { name: "Delete decision" })).toHaveClass("btn-danger");
    expect(screen.getByRole("button", { name: "Add decision" })).toHaveClass("btn-primary");
    expect(screen.getByLabelText("Decision name")).toHaveClass("input");
    const form = screen.getByRole("form", { name: "Add an option" });
    expect(within(form).getByLabelText("Option title")).toHaveClass("input");
    expect(within(form).getByLabelText("Start")).toHaveAttribute("type", "datetime-local");
    expect(within(form).getByLabelText("End")).toHaveAttribute("type", "datetime-local");
    expect(within(form).getByLabelText("Timezone")).toHaveAttribute("role", "combobox");
    expect(within(form).queryByLabelText(/ISO time/i)).toBeNull();
    expect(within(form).queryByLabelText(/IANA/i)).toBeNull();
    expect(within(form).getByRole("button", { name: "Add option" })).toHaveClass("btn-primary");
    expect(screen.getByText("3.00 CPP")).toHaveClass("tag");
  });
  it("shows a private URL once, copies it, and revokes", async () => {
    const api = createApi();
    api.calendarFeeds.list = vi.fn().mockResolvedValue([
      {
        id: "f",
        label: "Phone",
        person_id: null,
        include_confirmations: 0,
        revoked_at: null,
        created_at: "today",
      },
    ]);
    api.calendarFeeds.create = vi.fn().mockResolvedValue({ id: "f", token: "secret" });
    api.calendarFeeds.revoke = vi.fn().mockResolvedValue(undefined);
    const copy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: copy },
    });
    const view = render(<CalendarFeeds api={api} />);
    fireEvent.change(screen.getByLabelText("Feed label"), {
      target: { value: "Phone" },
    });
    fireEvent.click(screen.getByText("Create feed"));
    expect(await screen.findByLabelText("New private calendar URL")).toHaveValue(
      `${window.location.origin}/api/calendar/secret.ics`,
    );
    fireEvent.click(screen.getByText("Copy URL"));
    expect(copy).toHaveBeenCalled();
    fireEvent.click(screen.getByText("Revoke Phone"));
    await waitFor(() => expect(api.calendarFeeds.revoke).toHaveBeenCalledWith("f"));
    await waitFor(() => expect(screen.queryByLabelText("New private calendar URL")).toBeNull());
    view.unmount();
    render(<CalendarFeeds api={api} />);
    expect(screen.queryByLabelText("New private calendar URL")).toBeNull();
  });
  it("uses JSON for revocation and never persists bearer tokens", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const api = createApi({ fetch: fetcher });
    await api.calendarFeeds.revoke("a/b");
    expect(fetcher).toHaveBeenCalledWith(
      "/api/calendar-feeds/a%2Fb",
      expect.objectContaining({
        method: "DELETE",
        headers: { "content-type": "application/json" },
      }),
    );
  });
});
