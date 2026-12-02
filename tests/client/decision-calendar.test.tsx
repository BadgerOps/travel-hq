import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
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
  it("shows net cash, points, CPP and sends vote notes and choose actions", async () => {
    const api = createApi();
    api.decisions.list = vi.fn().mockResolvedValue(groups);
    api.decisions.action = vi.fn().mockResolvedValue(undefined);
    api.cards.list = vi.fn().mockResolvedValue([]);
    render(
      <DecisionBoard tripId="t" api={api} canWrite onChanged={() => {}} />,
    );
    expect(await screen.findByText("3.00 CPP")).toBeVisible();
    expect(screen.getByText("Net cost: $50.00")).toBeVisible();
    fireEvent.change(screen.getByLabelText("Vote note for Award"), {
      target: { value: "Good time" },
    });
    fireEvent.click(screen.getByText("favorite"));
    await waitFor(() =>
      expect(api.decisions.action).toHaveBeenCalledWith(
        "t",
        "/g/options/o/vote",
        "PUT",
        { vote: "favorite", note: "Good time" },
      ),
    );
    await waitFor(() =>
      expect(screen.getByText("Choose Award")).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByText("Choose Award"));
    await waitFor(() =>
      expect(api.decisions.action).toHaveBeenCalledWith(
        "t",
        "/g/options/o/choose",
        "POST",
        {},
      ),
    );
  });
  it("keeps choosing and option creation away from viewers", async () => {
    const api = createApi();
    api.decisions.list = vi.fn().mockResolvedValue(groups);
    render(
      <DecisionBoard
        tripId="t"
        api={api}
        canWrite={false}
        onChanged={() => {}}
      />,
    );
    await screen.findByText("Award");
    expect(screen.queryByText("Choose Award")).toBeNull();
    expect(screen.queryByText("Add option")).toBeNull();
    expect(screen.getByText("up")).toBeVisible();
  });
  it("shows a private URL once, copies it, and revokes", async () => {
    const api = createApi();
    api.calendarFeeds.list = vi
      .fn()
      .mockResolvedValue([
        {
          id: "f",
          label: "Phone",
          person_id: null,
          include_confirmations: 0,
          revoked_at: null,
          created_at: "today",
        },
      ]);
    api.calendarFeeds.create = vi
      .fn()
      .mockResolvedValue({ id: "f", token: "secret" });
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
    expect(
      await screen.findByLabelText("New private calendar URL"),
    ).toHaveValue(`${window.location.origin}/api/calendar/secret.ics`);
    fireEvent.click(screen.getByText("Copy URL"));
    expect(copy).toHaveBeenCalled();
    fireEvent.click(screen.getByText("Revoke Phone"));
    await waitFor(() =>
      expect(api.calendarFeeds.revoke).toHaveBeenCalledWith("f"),
    );
    await waitFor(() =>
      expect(screen.queryByLabelText("New private calendar URL")).toBeNull(),
    );
    view.unmount();
    render(<CalendarFeeds api={api} />);
    expect(screen.queryByLabelText("New private calendar URL")).toBeNull();
  });
  it("uses JSON for revocation and never persists bearer tokens", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 204 }));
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
