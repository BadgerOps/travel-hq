import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { MaskedValue } from "../../../src/client/components/MaskedValue.js";
import { BookingSharingControl } from "../../../src/client/components/SharingSlider.js";
import { DecisionBoard } from "../../../src/client/components/DecisionBoard.js";
import { PersonFilter } from "../../../src/client/dayview/PersonFilter.js";
import { Audit } from "../../../src/client/pages/Audit.js";
import { Shell } from "../../../src/client/components/Shell.js";
import { IdentityProvider } from "../../../src/client/api/identity.js";
import type { Booking } from "../../../src/client/api/types.js";
import type { DecisionGroup } from "../../../src/server/repos/decision.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Focus-safe async controls and accessible widget indicators", () => {
  describe("MaskedValue focus management and aria-disabled", () => {
    it("keeps focus on the reveal button during in-flight request, ignores duplicate clicks, and moves focus to Hide on reveal", async () => {
      const user = userEvent.setup();
      const pending = deferred<string | null>();
      const onReveal = vi.fn(() => pending.promise);

      render(<MaskedValue masked="••••X4T2" label="passport number" onReveal={onReveal} />);
      const revealBtn = screen.getByRole("button", { name: "Reveal passport number" });

      await user.click(revealBtn);
      expect(revealBtn).toHaveAttribute("aria-disabled", "true");
      expect(revealBtn).toHaveAttribute("aria-busy", "true");
      expect(revealBtn).not.toBeDisabled();
      expect(document.activeElement).toBe(revealBtn);

      // Second click while busy is ignored without dropping focus
      await user.click(revealBtn);
      expect(onReveal).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(revealBtn);

      pending.resolve("ABCDX4T2");
      expect(await screen.findByText("ABCDX4T2")).toBeInTheDocument();

      // Focus moves to the interactive Hide button instead of document.body
      const hideBtn = screen.getByRole("button", { name: "Hide passport number" });
      expect(document.activeElement).toBe(hideBtn);
      expect(document.activeElement).not.toBe(document.body);

      // Clicking Hide returns focus to the Reveal button
      await user.click(hideBtn);
      const restoredReveal = screen.getByRole("button", { name: "Reveal passport number" });
      expect(document.activeElement).toBe(restoredReveal);
    });

    it("moves focus to the focusable error notice on reveal failure instead of document.body", async () => {
      const user = userEvent.setup();
      render(
        <MaskedValue
          masked="••••X4T2"
          label="passport number"
          onReveal={async () => {
            throw new Error("403");
          }}
        />,
      );
      await user.click(screen.getByRole("button", { name: "Reveal passport number" }));
      const notice = await screen.findByText(/not allowed to see this/i);
      expect(document.activeElement).toBe(notice);
      expect(document.activeElement).not.toBe(document.body);
    });
  });

  describe("BookingSharingControl focus retention", () => {
    it("uses aria-disabled during save, keeps focus on the switch, and ignores duplicate activations", async () => {
      const user = userEvent.setup();
      const pending = deferred<Booking>();
      const setSharing = vi.fn(() => pending.promise);
      const booking = {
        id: "b1",
        tripId: "t1",
        sourceInboundEmailId: null,
        kind: "other",
        title: "Dinner",
        location: null,
        startsAt: "2026-12-10T18:00:00.000Z",
        startsAtTz: "UTC",
        endsAt: null,
        endsAtTz: null,
        confirmationNumberMasked: null,
        costCents: 1000,
        pointsUsed: null,
        pointsProgram: null,
        status: "booked",
        details: {},
        personIds: [],
        visibility: "private",
        ownedByViewer: true,
      } as Booking;

      render(
        <BookingSharingControl
          booking={booking}
          api={{ bookings: { setSharing } } as never}
          householdName="Alpha"
          canWrite
        />,
      );

      const toggle = screen.getByRole("switch");
      await user.click(toggle);

      expect(toggle).toHaveAttribute("aria-disabled", "true");
      expect(toggle).toHaveAttribute("aria-busy", "true");
      expect(toggle).not.toBeDisabled();
      expect(document.activeElement).toBe(toggle);
      expect(document.activeElement).not.toBe(document.body);

      // Duplicate activation while in flight is ignored
      await user.click(toggle);
      expect(setSharing).toHaveBeenCalledTimes(1);

      pending.resolve({ ...booking, visibility: "shared" });
      await waitFor(() => expect(toggle).not.toHaveAttribute("aria-disabled"));
      expect(document.activeElement).toBe(toggle);
    });
  });

  describe("DecisionBoard scoped aria-disabled locking", () => {
    it("locks only the active option with aria-disabled, retains focus, and leaves sibling options interactive", async () => {
      const user = userEvent.setup();
      const groups: DecisionGroup[] = [
        {
          id: "g1",
          trip_id: "t1",
          title: "Where to stay",
          status: "open",
          booking_id: null,
          options: [
            {
              id: "o1",
              title: "Hotel A",
              kind: "lodging",
              location: null,
              starts_at: null,
              starts_at_tz: null,
              ends_at: null,
              ends_at_tz: null,
              cost_cents: 10000,
              points_used: 0,
              points_program: null,
              cash_comparable_cents: null,
              credit_perk_id: null,
              netCents: 10000,
              cpp: null,
              status: "open",
              details: {},
              votes: [],
            },
            {
              id: "o2",
              title: "Hotel B",
              kind: "lodging",
              location: null,
              starts_at: null,
              starts_at_tz: null,
              ends_at: null,
              ends_at_tz: null,
              cost_cents: 12000,
              points_used: 0,
              points_program: null,
              cash_comparable_cents: null,
              credit_perk_id: null,
              netCents: 12000,
              cpp: null,
              status: "open",
              details: {},
              votes: [],
            },
          ],
        },
      ];

      const pendingVote = deferred<void>();
      const action = vi.fn(() => pendingVote.promise);
      const api = {
        decisions: {
          list: vi.fn(async () => groups),
          action,
        },
        cards: { list: vi.fn(async () => []) },
        billing: { status: vi.fn(async () => ({ enforced: false, tier: "free", features: {} })) },
      };

      render(
        <DecisionBoard
          tripId="t1"
          api={api as never}
          canWrite
          onChanged={vi.fn()}
        />,
      );

      const groupA = await screen.findByRole("group", { name: "Votes for Hotel A" });
      const groupB = screen.getByRole("group", { name: "Votes for Hotel B" });
      const yesA = within(groupA).getByRole("button", { name: /Yes/ });
      const yesB = within(groupB).getByRole("button", { name: /Yes/ });

      await user.click(yesA);

      // Option A's button is aria-disabled and retains focus
      expect(yesA).toHaveAttribute("aria-disabled", "true");
      expect(yesA).toHaveAttribute("aria-busy", "true");
      expect(yesA).not.toBeDisabled();
      expect(document.activeElement).toBe(yesA);
      expect(document.activeElement).not.toBe(document.body);

      // Duplicate click on Option A is ignored
      await user.click(yesA);
      expect(action).toHaveBeenCalledTimes(1);

      // Sibling Option B is NOT disabled
      expect(yesB).not.toHaveAttribute("aria-disabled");
      expect(yesB).not.toBeDisabled();

      pendingVote.resolve();
      await waitFor(() => expect(yesA).not.toHaveAttribute("aria-disabled"));
      expect(document.activeElement).toBe(yesA);
    });
  });

  describe("Shell household switcher keyboard safety", () => {
    it("never switches households or navigates on keyboard focus/arrow keys until explicit activation", async () => {
      const user = userEvent.setup();
      const households = [
        { id: "hh-a", name: "Alpha", role: "owner" as const, active: true },
        { id: "hh-b", name: "Bravo", role: "viewer" as const, active: false },
      ];
      const select = vi.fn(async () => households[1]);
      const providerApi = {
        me: async () => ({
          userId: "u1",
          householdId: "hh-a",
          email: "ava@example.com",
          role: "owner" as const,
          displayName: "Ava",
        }),
        households: {
          list: vi.fn(async () => households),
          select,
          create: vi.fn(),
        },
      };
      const loc = memoryLocation({ path: "/trips/t1", record: true });

      render(
        <IdentityProvider api={providerApi as never}>
          <Router hook={loc.hook}>
            <Shell
              identity={{ email: "ava@example.com", role: "owner", displayName: "Ava" } as never}
              api={{ auth: { logout: vi.fn() } } as never}
            >
              <p>trip page</p>
            </Shell>
          </Router>
        </IdentityProvider>,
      );

      await user.click(await screen.findByRole("button", { name: "Account menu" }));
      const group = screen.getByRole("group", { name: "Switch Household" });
      const alpha = within(group).getByRole("button", { name: "Alpha" });
      const bravo = within(group).getByRole("button", { name: "Bravo" });

      expect(alpha).toHaveAttribute("aria-current", "true");
      expect(alpha.querySelector("svg")).not.toBeNull();
      expect(bravo).not.toHaveAttribute("aria-current");
      expect(bravo.querySelector("svg")).toBeNull();

      // Focusing and pressing ArrowDown / Tab never triggers switch or navigation
      alpha.focus();
      await user.keyboard("{ArrowDown}");
      bravo.focus();
      await user.keyboard("{ArrowUp}");
      expect(select).not.toHaveBeenCalled();
      expect(loc.history[loc.history.length - 1]).toBe("/trips/t1");

      // Explicit Enter activation performs the switch and navigates to "/"
      bravo.focus();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(select).toHaveBeenCalledWith("hh-b"));
      await waitFor(() => expect(loc.history[loc.history.length - 1]).toBe("/"));
    });
  });

  describe("Filter chips non-color pressed indicator", () => {
    it("shows a checkmark icon on pressed PersonFilter chips", () => {
      const { rerender } = render(
        <PersonFilter
          people={[{ id: "p1", displayName: "Ava" }]}
          selected={null}
          onSelect={vi.fn()}
        />,
      );

      const everyone = screen.getByRole("button", { name: "Everyone" });
      const ava = screen.getByRole("button", { name: /Ava/ });
      expect(everyone).toHaveAttribute("aria-pressed", "true");
      expect(everyone.querySelector("svg")).not.toBeNull();
      expect(ava).toHaveAttribute("aria-pressed", "false");
      expect(ava.querySelector("svg")).toBeNull();

      rerender(
        <PersonFilter
          people={[{ id: "p1", displayName: "Ava" }]}
          selected="p1"
          onSelect={vi.fn()}
        />,
      );

      expect(screen.getByRole("button", { name: "Everyone" }).querySelector("svg")).toBeNull();
      expect(screen.getByRole("button", { name: /Ava/ }).querySelector("svg")).not.toBeNull();
    });

    it("shows a checkmark icon when Audit filter chip is pressed", async () => {
      const user = userEvent.setup();
      const api = {
        audit: {
          activity: vi.fn(async () => ({ entries: [], nextCursor: null })),
        },
      };
      render(<Audit api={api as never} />);

      const chip = screen.getByRole("button", { name: "Only other people's records" });
      expect(chip).toHaveAttribute("aria-pressed", "false");
      expect(chip.querySelector("svg")).toBeNull();

      await user.click(chip);
      expect(chip).toHaveAttribute("aria-pressed", "true");
      expect(chip.querySelector("svg")).not.toBeNull();
    });
  });
});
