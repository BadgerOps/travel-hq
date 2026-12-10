import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { computeAccessibleDescription, computeAccessibleName } from "dom-accessibility-api";
import { IdentityProvider } from "../../../src/client/api/identity.js";
import { Shell } from "../../../src/client/components/Shell.js";
import { DatePager } from "../../../src/client/dayview/DatePager.js";
import { InstanceInvitesCard } from "../../../src/client/household/InstanceInvitesCard.js";
import { EmailExtractionsView } from "../../../src/client/imports/EmailExtractionsView.js";
import { ImportReviewQueue } from "../../../src/client/imports/ImportReviewQueue.js";
import { Import } from "../../../src/client/pages/Import.js";
import { Settings } from "../../../src/client/pages/Settings.js";
import { CostAnalysisTab } from "../../../src/client/trip/CostAnalysisTab.js";
import { OverviewTab } from "../../../src/client/trip/OverviewTab.js";

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * Computes visible text inside an element while skipping `.sr-only` and
 * `aria-hidden="true"` nodes so we can verify WCAG 2.2 SC 2.5.3 (Label in Name)
 * directly against `computeAccessibleName`.
 */
function visibleTextOf(el: Element): string {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.textContent ?? "");
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const elem = node as Element;
    if (elem.getAttribute("aria-hidden") === "true") return;
    if (elem.classList.contains("sr-only")) return;
    for (const child of Array.from(elem.childNodes)) walk(child);
  };
  walk(el);
  return normalizeText(parts.join(""));
}

function expectLabelInName(control: Element, expectedVisibleLabel: string): string {
  const visible = normalizeText(expectedVisibleLabel);
  const accName = normalizeText(computeAccessibleName(control));
  expect(accName.toLowerCase()).toContain(visible.toLowerCase());
  expect(accName.toLowerCase().startsWith(visible.toLowerCase())).toBe(true);
  return accName;
}

const OWNER_IDENTITY = {
  email: "ava@example.com",
  role: "owner" as const,
  displayName: "Ava Badger",
  householdId: "hh-1",
  householdName: "Alpha",
  instanceAdmin: true,
};

function makeIdentityApi(
  households = [
    { id: "hh-1", name: "Alpha", role: "owner" as const, active: true },
    { id: "hh-2", name: "Bravo", role: "viewer" as const, active: false },
  ],
) {
  return {
    me: vi.fn(async () => OWNER_IDENTITY),
    households: {
      list: vi.fn(async () => households),
      select: vi.fn(async () => ({ ok: true })),
    },
    auth: { logout: vi.fn(async () => undefined) },
  };
}

describe("WCAG 2.2 SC 2.5.3 Label in Name", () => {
  it("Shell: household pill button accessible name starts with visible household name and role", async () => {
    const { hook } = memoryLocation({ path: "/" });
    const api = makeIdentityApi();
    render(
      <Router hook={hook}>
        <IdentityProvider api={api as never}>
          <Shell identity={OWNER_IDENTITY as never} api={api as never}>
            <div>Body</div>
          </Shell>
        </IdentityProvider>
      </Router>,
    );

    const pill = await screen.findByRole("button", { name: /^Alpha owner/ });
    const visible = visibleTextOf(pill);
    expect(visible).toBe("Alpha owner");
    expect(expectLabelInName(pill, visible)).toBe("Alpha owner, active household");
  });

  it("OverviewTab: day row button accessible name starts with visible day label and booking text", async () => {
    const dinner = {
      id: "b1",
      tripId: "t1",
      kind: "activity",
      title: "Welcome dinner",
      status: "booked",
      startsAt: "2026-10-09T19:00:00Z",
      endsAt: null,
      startZone: "UTC",
      endZone: null,
      location: null,
      confirmationNumber: null,
      costCents: null,
      currency: "USD",
      notes: null,
      details: {},
      travelerIds: [],
    };
    render(
      <OverviewTab
        trip={
          {
            id: "t1",
            title: "Fall Weekend",
            startsOn: "2026-10-09",
            endsOn: "2026-10-10",
            status: "upcoming",
            notes: null,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          } as never
        }
        bookings={[dinner as never]}
        people={[]}
        api={
          {
            trips: {
              revealConfirmation: vi.fn(),
              itinerary: vi.fn(async () => [
                { date: "2026-10-09", bookings: [dinner] },
                { date: "2026-10-10", bookings: [] },
              ]),
            },
          } as never
        }
        onOpenTab={vi.fn()}
      />,
    );

    const dayBtn = await screen.findByRole("button", { name: /^Fri 9 Welcome dinner/ });
    const visible = visibleTextOf(dayBtn);
    expect(visible).toBe("Fri 9 Welcome dinner");
    expect(expectLabelInName(dayBtn, visible)).toBe(
      "Fri 9 Welcome dinner, Friday, October 9, open in day-by-day view",
    );
  });

  it("DatePager: day radio accessible name matches short day label and full date is in description", () => {
    render(<DatePager dates={["2026-10-09", "2026-10-10"]} index={0} onChange={vi.fn()} />);

    const friRadio = screen.getByRole("radio", { name: "Fri 9" });
    expect(expectLabelInName(friRadio, "Fri 9")).toBe("Fri 9");
    expect(normalizeText(computeAccessibleDescription(friRadio))).toBe("Friday, October 9");

    const satRadio = screen.getByRole("radio", { name: "Sat 10" });
    expect(expectLabelInName(satRadio, "Sat 10")).toBe("Sat 10");
    expect(normalizeText(computeAccessibleDescription(satRadio))).toBe("Saturday, October 10");
  });

  it("CostAnalysisTab: day filter select uses wrapping label text", () => {
    render(
      <CostAnalysisTab
        trip={
          {
            id: "t1",
            title: "Fall Weekend",
            startsOn: "2026-10-09",
            endsOn: "2026-10-10",
            status: "upcoming",
          } as never
        }
        bookings={[]}
        rollup={
          {
            totalCents: 0,
            byCategory: {},
            byCurrency: {},
            unpricedCount: 0,
          } as never
        }
      />,
    );

    const select = screen.getByLabelText("Filter booking breakdown");
    expect(expectLabelInName(select, "Filter booking breakdown")).toBe("Filter booking breakdown");
  });

  it("Import: file input uses .dz-title via aria-labelledby and .dz-hint via aria-describedby", async () => {
    const { hook } = memoryLocation({ path: "/import" });
    const idApi = makeIdentityApi();
    const pageApi = {
      ...idApi,
      imports: {
        file: vi.fn(),
        pending: vi.fn(async () => []),
        accept: vi.fn(),
        createTrip: vi.fn(),
        dismiss: vi.fn(),
      },
      inboundEmails: { list: vi.fn(async () => []) },
      trips: { list: vi.fn(async () => []) },
      settings: { get: vi.fn(async () => ({ forwardAddress: "trip@example.com" })) },
      billing: { status: vi.fn(async () => ({ plan: "pro", features: {} })) },
    };

    render(
      <Router hook={hook}>
        <IdentityProvider api={idApi as never}>
          <Import api={pageApi as never} />
        </IdentityProvider>
      </Router>,
    );

    const fileInput = await screen.findByLabelText("Drop a confirmation here, or browse");
    expect(expectLabelInName(fileInput, "Drop a confirmation here, or browse")).toBe(
      "Drop a confirmation here, or browse",
    );
    expect(normalizeText(computeAccessibleDescription(fileInput))).toBe(
      "PDF up to 10 MiB · EML email up to 1 MB",
    );
  });

  it("InstanceInvitesCard: household name input uses wrapping label text", async () => {
    render(
      <InstanceInvitesCard
        api={
          {
            admin: {
              invites: {
                list: vi.fn(async () => []),
                create: vi.fn(),
                revoke: vi.fn(),
              },
            },
          } as never
        }
      />,
    );

    const input = await screen.findByLabelText("Family group name (optional)");
    expect(expectLabelInName(input, "Family group name (optional)")).toBe(
      "Family group name (optional)",
    );
  });

  it("EmailExtractionsView: View details button starts with visible text and appends subject", async () => {
    const { hook } = memoryLocation({ path: "/import" });
    render(
      <Router hook={hook}>
        <EmailExtractionsView
          api={
            {
              inboundEmails: {
                list: vi.fn(async () => [
                  {
                    id: "ie-1",
                    from: "reservations@hotel.example.com",
                    to: "trip@example.com",
                    subject: "Hotel confirmation",
                    status: "extracted",
                    error: null,
                    receivedAt: "2026-10-01T12:00:00.000Z",
                  },
                ]),
              },
            } as never
          }
        />
      </Router>,
    );

    const btn = await screen.findByRole("button", { name: /^View details/ });
    expect(visibleTextOf(btn)).toBe("View details");
    expect(expectLabelInName(btn, "View details")).toBe("View details for Hotel confirmation");
  });

  it("ImportReviewQueue: select-all checkbox and armed Confirm dismiss buttons preserve visible labels", async () => {
    const { hook } = memoryLocation({ path: "/import" });
    const idApi = makeIdentityApi();
    const queueApi = {
      imports: {
        pending: vi.fn(async () => [
          {
            id: "d-1",
            inboundEmailId: "s-1",
            source: {
              from: "airline@example.com",
              subject: "Delta itinerary",
              receivedAt: "2026-10-01T12:00:00.000Z",
            },
            kind: "flight",
            title: "Flight DL2586",
            status: "booked",
            startsAt: "2026-10-09T14:00:00Z",
            endsAt: null,
            startZone: "UTC",
            endZone: null,
            localStartsOn: "2026-10-09",
            localEndsOn: null,
            location: "ATL",
            confirmationNumber: "ABC123",
            costCents: null,
            currency: "USD",
            notes: null,
            details: {},
            suggestedTrip: null,
            duplicates: [],
          },
        ]),
        accept: vi.fn(),
        createTrip: vi.fn(),
        dismiss: vi.fn(),
      },
      trips: { list: vi.fn(async () => []) },
    };

    render(
      <Router hook={hook}>
        <IdentityProvider api={idApi as never}>
          <ImportReviewQueue api={queueApi as never} />
        </IdentityProvider>
      </Router>,
    );

    await screen.findByText("Flight DL2586");

    // Control 8: select-all checkbox
    const selectAll = screen.getByLabelText(/select all pending imports/i);
    expect(expectLabelInName(selectAll, "1 pending")).toBe("1 pending, select all pending imports");

    // Control 9 (per-row): armed Confirm dismiss button
    await userEvent.click(screen.getByRole("button", { name: "Dismiss Flight DL2586" }));
    const rowConfirm = screen.getByRole("button", { name: /^Confirm dismiss/ });
    expect(visibleTextOf(rowConfirm)).toBe("Confirm dismiss");
    expect(expectLabelInName(rowConfirm, "Confirm dismiss")).toBe(
      "Confirm dismiss for Flight DL2586",
    );

    // Back out and arm bulk Confirm dismiss
    await userEvent.click(screen.getByRole("button", { name: "Keep" }));
    await userEvent.click(selectAll);
    expect(expectLabelInName(selectAll, "1 selected")).toBe(
      "1 selected, select all pending imports",
    );
    await userEvent.click(screen.getByRole("button", { name: "Dismiss selected import" }));
    const bulkConfirm = screen.getByRole("button", { name: /^Confirm dismiss/ });
    expect(visibleTextOf(bulkConfirm)).toBe("Confirm dismiss");
    expect(expectLabelInName(bulkConfirm, "Confirm dismiss")).toBe("Confirm dismiss for 1 import");
  });

  it("Settings: ingest row button starts with visible email metadata and appends action", async () => {
    const { hook } = memoryLocation({ path: "/settings" });
    const idApi = makeIdentityApi();
    const settingsApi = {
      ...idApi,
      settings: {
        get: vi.fn(async () => ({
          forwardAddress: "trip@example.com",
          senderAllowlist: [],
          aiProvider: "workers_ai",
          aiModel: "@cf/openai/gpt-oss-20b",
          aiMaxTokens: 4096,
          hasAnthropicKey: false,
          rawRetentionExtractedDays: 7,
          rawRetentionFailedDays: 30,
        })),
        update: vi.fn(),
        models: vi.fn(async () => []),
        aiUsage: vi.fn(async () => ({ monthly: 0, monthlyLimit: 200, daily: 0, dailyLimit: 20 })),
        regenerateForwardAddress: vi.fn(),
      },
      inboundEmails: {
        list: vi.fn(async () => [
          {
            id: "ie-1",
            from: "reservations@hotel.example.com",
            to: "trip@example.com",
            subject: "Silverwood booking",
            status: "extracted",
            error: null,
            receivedAt: "2026-10-01T12:00:00.000Z",
          },
        ]),
        get: vi.fn(),
      },
      audit: { reveals: vi.fn(async () => []) },
      household: {
        current: vi.fn(async () => ({ id: "hh-1", name: "Alpha", role: "owner" })),
        members: vi.fn(async () => []),
        invites: vi.fn(async () => []),
      },
      admin: { invites: { list: vi.fn(async () => []) } },
      feeds: { list: vi.fn(async () => []) },
      billing: { status: vi.fn(async () => ({ plan: "pro", features: {} })) },
    };

    render(
      <Router hook={hook}>
        <IdentityProvider api={idApi as never}>
          <Settings api={settingsApi as never} />
        </IdentityProvider>
      </Router>,
    );

    const rowBtn = await screen.findByRole("button", { name: /^Silverwood booking/ });
    const visible = visibleTextOf(rowBtn);
    expect(visible).toContain("Silverwood booking");
    expect(visible).toContain("From reservations@hotel.example.com");
    const accName = expectLabelInName(rowBtn, visible);
    expect(accName).toBe(`${visible}, view parsed data`);
  });
});
