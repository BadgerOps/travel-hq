import { describe, it, expect, vi, afterEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { LiveAnnouncerProvider } from "../../../src/client/components/LiveAnnouncer.js";
import { Import } from "../../../src/client/pages/Import.js";
import { CalendarFeeds } from "../../../src/client/components/CalendarFeeds.js";
import { CancellationRadar } from "../../../src/client/home/CancellationRadar.js";
import { DecisionBoard } from "../../../src/client/components/DecisionBoard.js";
import { BookingSharingControl } from "../../../src/client/components/SharingSlider.js";
import { NotificationsCard } from "../../../src/client/settings/NotificationsCard.js";
import { Home } from "../../../src/client/pages/Home.js";
import { Settings } from "../../../src/client/pages/Settings.js";
import { createApi } from "../../../src/client/api/client.js";
import { IdentityProvider } from "../../../src/client/api/identity.js";
import { markOnline } from "../../../src/client/lib/connectivity.js";
import type { DecisionGroup } from "../../../src/server/repos/decision.js";

function politeRegion(): HTMLElement {
  const matches = screen.getAllByRole("status").filter((el) => el.classList.contains("sr-only"));
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

describe("LiveAnnouncer and StatusMessage integrations", () => {
  afterEach(() => {
    markOnline();
    vi.restoreAllMocks();
  });

  it("Import announces repeated copy actions without moving focus or losing button name", async () => {
    const copy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: copy },
    });
    const api = {
      settings: {
        get: vi.fn(async () => ({ forwardAddress: "trip@thetravelhq.app" })),
      },
      inboundEmails: { list: vi.fn(async () => []) },
      imports: { list: vi.fn(async () => []) },
      trips: { list: vi.fn(async () => []) },
      people: { list: vi.fn(async () => []) },
    };
    const { hook } = memoryLocation({ path: "/import" });
    render(
      <Router hook={hook}>
        <LiveAnnouncerProvider>
          <Import api={api as never} />
        </LiveAnnouncerProvider>
      </Router>,
    );

    const btn = await screen.findByRole("button", {
      name: /Forward to trip@thetravelhq\.app/i,
    });
    btn.focus();
    expect(btn).toHaveFocus();

    fireEvent.click(btn);
    await waitFor(() => expect(politeRegion()).toHaveTextContent("Forwarding address copied."));
    expect(btn).toHaveFocus();
    expect(btn).toHaveAccessibleName(/Forward to trip@thetravelhq\.app/i);

    // Clicking copy a second time still announces politely.
    fireEvent.click(btn);
    expect(copy).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(politeRegion()).toHaveTextContent("Forwarding address copied."));
    expect(btn).toHaveFocus();
  });

  it("CalendarFeeds announces feed creation and repeated URL copies while keeping copy button name and focus", async () => {
    const copy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: copy },
    });
    const api = createApi();
    api.calendarFeeds.list = vi.fn().mockResolvedValue([]);
    api.calendarFeeds.create = vi.fn().mockResolvedValue({ id: "f1", token: "secret-tok" });

    render(
      <LiveAnnouncerProvider>
        <CalendarFeeds api={api} />
      </LiveAnnouncerProvider>,
    );

    fireEvent.change(screen.getByLabelText("Feed label"), {
      target: { value: "Phone" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create feed" }));

    await waitFor(() => expect(politeRegion()).toHaveTextContent("Calendar feed Phone created."));

    const copyBtn = await screen.findByRole("button", { name: "Copy URL" });
    copyBtn.focus();
    fireEvent.click(copyBtn);
    await waitFor(() => expect(politeRegion()).toHaveTextContent("Calendar feed URL copied."));
    expect(copyBtn).toHaveFocus();
    expect(copyBtn).toHaveAccessibleName("Copy URL");

    fireEvent.click(copyBtn);
    expect(copy).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(politeRegion()).toHaveTextContent("Calendar feed URL copied."));
    expect(copyBtn).toHaveFocus();
  });

  it("CancellationRadar announces when a 48h checklist reminder is added", async () => {
    const api = {
      checklist: {
        list: vi.fn(async () => []),
        create: vi.fn(async () => ({ id: "c1" })),
      },
    };
    const entries = [
      {
        booking: {
          id: "b1",
          tripId: "t1",
          title: "Park Hyatt Tokyo",
          cancelBy: "2026-09-10T18:00:00.000Z",
          cancelByTz: "Asia/Tokyo",
          refundability: "free_cancellation",
        },
        trip: { id: "t1", title: "Japan" },
        msLeft: 2 * 86_400_000,
      },
    ];
    const { hook } = memoryLocation({ path: "/" });
    render(
      <Router hook={hook}>
        <LiveAnnouncerProvider>
          <CancellationRadar
            entries={entries as never}
            api={api as never}
            today="2026-09-08"
            canWrite
          />
        </LiveAnnouncerProvider>
      </Router>,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: /Add 48h checklist reminder for Park Hyatt Tokyo/i,
      }),
    );

    await waitFor(() =>
      expect(politeRegion()).toHaveTextContent(
        "48-hour checklist reminder added for Park Hyatt Tokyo.",
      ),
    );
  });

  it("DecisionBoard announces votes, winner selection, and deletion", async () => {
    const groups: DecisionGroup[] = [
      {
        id: "g1",
        trip_id: "t1",
        title: "Hotel",
        status: "open",
        booking_id: null,
        options: [
          {
            id: "o1",
            title: "Hilton",
            kind: "lodging",
            details: {},
            status: "open",
            cost_cents: 20000,
            points_used: null,
            points_program: null,
            cash_comparable_cents: null,
            credit_perk_id: null,
            location: null,
            starts_at: null,
            starts_at_tz: null,
            ends_at: null,
            ends_at_tz: null,
            netCents: 20000,
            cpp: null,
            votes: [],
          },
        ],
      },
    ];
    const api = createApi();
    api.decisions.list = vi.fn().mockResolvedValue(groups);
    api.decisions.action = vi.fn().mockResolvedValue(undefined);
    api.cards.list = vi.fn().mockResolvedValue([]);

    render(
      <LiveAnnouncerProvider>
        <DecisionBoard tripId="t1" api={api} canWrite onChanged={() => {}} />
      </LiveAnnouncerProvider>,
    );

    await screen.findByText("Hilton");

    fireEvent.click(screen.getByRole("button", { name: /^Top pick/ }));
    await waitFor(() => expect(politeRegion()).toHaveTextContent("Vote saved for Hilton."));

    fireEvent.click(screen.getByRole("button", { name: "Choose Hilton" }));
    await waitFor(() =>
      expect(politeRegion()).toHaveTextContent("Hilton chosen and added to itinerary."),
    );

    fireEvent.click(screen.getByRole("button", { name: "Delete decision" }));
    await waitFor(() => expect(politeRegion()).toHaveTextContent("Deleted decision Hotel."));
  });

  it("BookingSharingControl announces when sharing settings are saved", async () => {
    const api = {
      bookings: {
        setSharing: vi.fn(async () => ({
          visibility: "shared",
          shareCost: false,
          shareConfirmation: false,
        })),
      },
    };
    const booking = {
      id: "b1",
      visibility: "private",
      shareCost: false,
      shareConfirmation: false,
      ownedByViewer: true,
    };

    render(
      <LiveAnnouncerProvider>
        <BookingSharingControl
          booking={booking as never}
          api={api as never}
          householdName="Home"
          canWrite
        />
      </LiveAnnouncerProvider>,
    );

    fireEvent.click(screen.getByRole("switch"));
    await waitFor(() => expect(politeRegion()).toHaveTextContent("Booking sharing saved: shared."));
  });

  it("NotificationsCard renders loading state with role='status' and announces test notification results", async () => {
    let resolvePrefs: (value: unknown) => void;
    const api = {
      notifications: {
        preferences: vi.fn(
          () =>
            new Promise((resolve) => {
              resolvePrefs = resolve;
            }),
        ),
        devices: vi.fn(async () => ({
          devices: [
            {
              id: "d1",
              endpoint: "https://push.example/1",
              host: "push.example",
              createdAt: "2026-09-01T00:00:00.000Z",
              lastSuccessAt: null,
            },
          ],
        })),
        test: vi.fn(async () => ({
          results: [{ id: "d1", host: "push.example", outcome: "sent", pruned: false }],
        })),
      },
    };

    render(
      <LiveAnnouncerProvider>
        <NotificationsCard api={api as never} />
      </LiveAnnouncerProvider>,
    );

    expect(
      screen.getAllByRole("status").some((el) => el.textContent === "Checking this device…"),
    ).toBe(true);

    resolvePrefs!({
      vapidPublicKey: null,
      preferences: {
        digestEnabled: false,
        digestSendTime: "08:00",
        remindersEnabled: true,
        reminderLeadMinutes: 60,
      },
      timezone: { timezone: null, source: null },
    });

    const sendBtn = await screen.findByRole("button", {
      name: "Send me a test notification",
    });
    await waitFor(() => expect(sendBtn).not.toBeDisabled());
    fireEvent.click(sendBtn);

    await waitFor(() =>
      expect(politeRegion()).toHaveTextContent("Test notification delivered to 1 device."),
    );
  });

  it("Home exposes role='status' while loading and role='alert' on error", async () => {
    const pendingApi = {
      trips: {
        list: vi.fn(() => new Promise(() => {})),
        summaries: vi.fn(() => new Promise(() => {})),
      },
      people: { list: vi.fn(() => new Promise(() => {})) },
      imports: { list: vi.fn(async () => []) },
    };
    const { unmount } = render(<Home api={pendingApi as never} />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading…");
    unmount();

    const failingApi = {
      trips: {
        list: vi.fn(async () => {
          throw new Error("Network down");
        }),
        summaries: vi.fn(async () => {
          throw new Error("Network down");
        }),
      },
      people: { list: vi.fn(async () => []) },
      imports: { list: vi.fn(async () => []) },
    };
    render(<Home api={failingApi as never} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Something went wrong reaching Travel HQ/i,
    );
  });

  it("Settings exposes role='status' for loading and key removal notice, and role='alert' for AI usage error", async () => {
    const api = {
      settings: {
        get: vi.fn(async () => ({
          forwardAddress: "trip@thetravelhq.app",
          senderAllowlist: [],
          aiProvider: "workers-ai",
          aiModel: "@cf/meta/llama-3.1-8b-instruct",
          aiMaxTokens: 4096,
          anthropicModel: "claude-sonnet-4-20250514",
          anthropicKeyConfigured: true,
          extractionInstructions: "",
        })),
        aiUsage: vi.fn(async () => {
          throw new Error("Quota service unavailable");
        }),
        aiModels: vi.fn(async () => ({ models: [] })),
      },
      people: { list: vi.fn(async () => []) },
      household: {
        current: vi.fn(async () => ({ id: "h1", name: "Home" })),
        members: vi.fn(async () => []),
        invites: vi.fn(async () => []),
      },
      inboundEmails: { list: vi.fn(async () => []) },
      audit: { reveals: vi.fn(async () => []) },
      calendarFeeds: { list: vi.fn(async () => []) },
    };

    render(
      <IdentityProvider
        api={
          {
            me: vi.fn(async () => ({
              userId: "u1",
              email: "owner@example.com",
              householdId: "h1",
              role: "owner",
            })),
          } as never
        }
      >
        <Settings api={api as never} />
      </IdentityProvider>,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Loading…");

    expect(await screen.findByRole("alert")).toHaveTextContent(/AI usage is unavailable/i);

    fireEvent.click(await screen.findByRole("button", { name: /Remove/i }));
    expect(screen.getByRole("status")).toHaveTextContent(
      "Key will be removed when settings are saved.",
    );
  });
});
