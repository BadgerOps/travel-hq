import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  BookingSharingControl,
  SharingSlider,
} from "../../../src/client/components/SharingSlider.js";
import { TripAccessDialog } from "../../../src/client/trip/TripAccessDialog.js";
import { LiveAnnouncerProvider } from "../../../src/client/components/LiveAnnouncer.js";
import { markOffline, resetConnectivityForTests } from "../../../src/client/lib/connectivity.js";
import {
  PENDING_TRIP_INVITE_KEY,
  PENDING_TRIP_INVITE_TTL_MS,
  TripInviteLanding,
  takeTripInviteToken,
} from "../../../src/client/components/TripInviteLanding.js";
import { AuthGate } from "../../../src/client/components/AuthGate.js";
import { IdentityProvider } from "../../../src/client/api/identity.js";
import { CostAnalysisTab } from "../../../src/client/trip/CostAnalysisTab.js";
import { BookingDialog } from "../../../src/client/trip/BookingDialog.js";
import { radarEntries } from "../../../src/client/lib/cancellation.js";
import { DecisionBoard } from "../../../src/client/components/DecisionBoard.js";
import { ApiError } from "../../../src/client/api/client.js";
import type { Booking, Sharing, Trip, TripRollup } from "../../../src/client/api/types.js";

/** Cross-household trip collaboration (#96), client side. */

const trip: Trip = {
  id: "t-a",
  title: "Lisbon",
  destination: "Lisbon",
  startsOn: "2026-12-10",
  endsOn: "2026-12-12",
  status: "planning",
  notes: null,
  photoUrl: null,
  isSharedTrip: false,
  collaboratingHouseholdCount: 1,
  viewerHouseholdId: "hh-a",
  viewerHouseholdName: "Alpha",
};

function booking(overrides: Partial<Booking>): Booking {
  return {
    id: "b1",
    tripId: trip.id,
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
    ...overrides,
  } as Booking;
}

function Harness({ initial, onChange }: { initial: Sharing; onChange?: (s: Sharing) => void }) {
  const [value, setValue] = useState(initial);
  return (
    <SharingSlider
      householdName="Alpha"
      value={value}
      onChange={(next) => {
        setValue(next);
        onChange?.(next);
      }}
    />
  );
}

describe("SharingSlider", () => {
  it("defaults to Private for one household, with the share boxes inert", () => {
    render(
      <Harness initial={{ visibility: "private", shareCost: false, shareConfirmation: false }} />,
    );
    const toggle = screen.getByRole("switch");
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(toggle).toHaveTextContent("Private · Only Alpha");
    expect(screen.getByLabelText("Share cost")).toBeDisabled();
    expect(screen.getByLabelText("Share confirmation #")).toBeDisabled();
  });

  it("slides to Shared, enables the boxes, and clears them when slid back", async () => {
    const onChange = vi.fn();
    render(
      <Harness
        initial={{ visibility: "private", shareCost: false, shareConfirmation: false }}
        onChange={onChange}
      />,
    );
    await userEvent.click(screen.getByRole("switch"));
    expect(screen.getByRole("switch")).toHaveTextContent("Shared · Everyone on trip");
    await userEvent.click(screen.getByLabelText("Share cost"));
    await userEvent.click(screen.getByLabelText("Share confirmation #"));
    expect(onChange).toHaveBeenLastCalledWith({
      visibility: "shared",
      shareCost: true,
      shareConfirmation: true,
    });
    await userEvent.click(screen.getByRole("switch"));
    expect(onChange).toHaveBeenLastCalledWith({
      visibility: "private",
      shareCost: false,
      shareConfirmation: false,
    });
    expect(screen.getByLabelText("Share cost")).not.toBeChecked();
  });

  it("can omit the confirmation box (decision options)", () => {
    render(
      <SharingSlider
        householdName="Alpha"
        showConfirmation={false}
        value={{ visibility: "shared", shareCost: false, shareConfirmation: false }}
        onChange={() => {}}
      />,
    );
    expect(screen.queryByLabelText("Share confirmation #")).toBeNull();
    expect(screen.getByLabelText("Share cost")).toBeEnabled();
  });
});

describe("BookingSharingControl", () => {
  it("saves the owner's slider straight to the sharing endpoint", async () => {
    const setSharing = vi.fn(async () => booking({}));
    const onChanged = vi.fn();
    render(
      <BookingSharingControl
        booking={booking({ visibility: "private", ownedByViewer: true })}
        api={{ bookings: { setSharing } } as never}
        householdName="Alpha"
        canWrite
        onChanged={onChanged}
      />,
    );
    await userEvent.click(screen.getByRole("switch"));
    expect(setSharing).toHaveBeenCalledWith("b1", {
      visibility: "shared",
      shareCost: false,
      shareConfirmation: false,
    });
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it("rolls back and explains when the server refuses", async () => {
    const setSharing = vi.fn(async () => {
      throw new ApiError("PUT /api/bookings/b1/sharing → 403", 403);
    });
    render(
      <BookingSharingControl
        booking={booking({ visibility: "private", ownedByViewer: true })}
        api={{ bookings: { setSharing } } as never}
        householdName="Alpha"
        canWrite
      />,
    );
    await userEvent.click(screen.getByRole("switch"));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false");
  });

  it("shows only the owner on another household's booking -- no slider", () => {
    render(
      <BookingSharingControl
        booking={booking({
          ownedByViewer: false,
          ownerHouseholdName: "Bravo",
          visibility: "shared",
        })}
        api={{ bookings: { setSharing: vi.fn() } } as never}
        householdName="Alpha"
        canWrite
      />,
    );
    expect(screen.getByText("Shared by Bravo")).toBeInTheDocument();
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("renders the two-segment pill and the booking-card subtoggle bar", async () => {
    const setSharing = vi.fn(async (_id: string, s: Sharing) =>
      booking({ ...s, ownedByViewer: true }),
    );
    const { container } = render(
      <BookingSharingControl
        booking={booking({ visibility: "private", ownedByViewer: true })}
        api={{ bookings: { setSharing } } as never}
        householdName="Alpha"
        canWrite
      />,
    );
    const toggle = screen.getByRole("switch", { name: "Visibility: Private · Only Alpha" });
    expect(toggle).toHaveClass("vis-slider");
    expect(toggle.querySelector(".vis-seg.is-private")).toHaveTextContent("Private");
    expect(container.querySelector(".booking-subtoggles")).toHaveTextContent("Private to Alpha");
    toggle.focus();
    await userEvent.keyboard(" ");
    expect(setSharing).toHaveBeenCalledWith("b1", {
      visibility: "shared",
      shareCost: false,
      shareConfirmation: false,
    });
    await waitFor(() => expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "true"));
    expect(screen.getByRole("switch").querySelector(".vis-seg.is-shared")).toHaveTextContent(
      "Shared",
    );
    expect(screen.getByLabelText("Share cost")).toBeEnabled();
    expect(screen.getByLabelText("Share confirmation #")).toBeEnabled();
  });
});

function accessApi() {
  return {
    trips: {
      members: vi.fn(async () => []),
      invite: vi.fn(),
      removeMember: vi.fn(),
      collaborators: vi.fn(async () => ({
        households: [
          {
            householdId: "hh-b",
            householdName: "Bravo",
            role: "contributor" as const,
            createdAt: "x",
          },
        ],
        invites: [
          {
            id: "inv-1",
            tripId: "t-a",
            role: "viewer" as const,
            expiresAt: "2026-12-09T00:00:00.000Z",
            acceptedAt: null,
            acceptedByHouseholdId: null,
            revokedAt: null,
            createdAt: "x",
            status: "pending" as const,
          },
        ],
      })),
      createCollaboratorInvite: vi.fn(async () => ({
        invite: {} as never,
        url: "https://travel.example/trip-invite#secret-token-value",
      })),
      revokeCollaboratorInvite: vi.fn(async () => ({}) as never),
      setCollaboratorRole: vi.fn(async () => ({}) as never),
      removeCollaborator: vi.fn(async () => undefined),
    },
  };
}

describe("TripAccessDialog households", () => {
  afterEach(() => {
    resetConnectivityForTests(true, null);
    vi.useRealTimers();
  });

  it("lists collaborating households and pending invites next to individual guests", async () => {
    const api = accessApi();
    render(<TripAccessDialog trip={trip} api={api as never} onClose={() => {}} />);
    const households = await screen.findByRole("region", { name: "Collaborating households" });
    expect(await within(households).findByText("Bravo")).toBeInTheDocument();
    expect(within(households).getByText(/Can view shared · expires/)).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Individual guests" })).toBeInTheDocument();
  });

  it("mints a fragment link with the chosen role", async () => {
    const api = accessApi();
    render(<TripAccessDialog trip={trip} api={api as never} onClose={() => {}} />);
    await screen.findByText("Bravo");
    await userEvent.selectOptions(screen.getByLabelText("Household access"), "viewer");
    await userEvent.click(screen.getByRole("button", { name: /Create invite link/ }));
    expect(api.trips.createCollaboratorInvite).toHaveBeenCalledWith("t-a", "viewer");
    expect(await screen.findByLabelText("Household invite link")).toHaveValue(
      "https://travel.example/trip-invite#secret-token-value",
    );
  });

  it("re-roles, removes households and revokes invites behind two-step inline confirmation", async () => {
    const api = accessApi();
    render(<TripAccessDialog trip={trip} api={api as never} onClose={() => {}} />);
    await screen.findByText("Bravo");
    const householdsRegion = screen.getByRole("region", { name: "Collaborating households" });

    // Arm Bravo removal, verify no API call yet and consequence copy is shown, then cancel.
    await userEvent.click(within(householdsRegion).getByRole("button", { name: "Remove Bravo" }));
    expect(api.trips.removeCollaborator).not.toHaveBeenCalled();
    expect(
      within(householdsRegion).getByText(
        /Resets their shared bookings and decision options to private and re-seals confirmation numbers\./,
      ),
    ).toBeInTheDocument();
    await userEvent.click(within(householdsRegion).getByRole("button", { name: "Cancel" }));
    expect(api.trips.removeCollaborator).not.toHaveBeenCalled();
    expect(
      within(householdsRegion).queryByText(/re-seals confirmation numbers/i),
    ).not.toBeInTheDocument();

    // Arm Bravo again, then change role -> armed state clears without calling removeCollaborator.
    await userEvent.click(within(householdsRegion).getByRole("button", { name: "Remove Bravo" }));
    expect(within(householdsRegion).getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText("Access for Bravo"), "viewer");
    expect(api.trips.setCollaboratorRole).toHaveBeenCalledWith("t-a", "hh-b", "viewer");
    expect(api.trips.removeCollaborator).not.toHaveBeenCalled();
    expect(
      within(householdsRegion).queryByRole("button", { name: "Cancel" }),
    ).not.toBeInTheDocument();

    // Arm pending invite revocation, verify single-row exclusivity & cancel, then confirm.
    await userEvent.click(
      within(householdsRegion).getByRole("button", { name: "Revoke Can view shared invite" }),
    );
    expect(api.trips.revokeCollaboratorInvite).not.toHaveBeenCalled();
    expect(
      within(householdsRegion).getByText(/This invite link stops working immediately\./),
    ).toBeInTheDocument();
    // Arming Bravo disarms the pending invite row.
    await userEvent.click(within(householdsRegion).getByRole("button", { name: "Remove Bravo" }));
    expect(
      within(householdsRegion).queryByText(/This invite link stops working immediately\./),
    ).not.toBeInTheDocument();
    expect(within(householdsRegion).getAllByRole("button", { name: "Cancel" })).toHaveLength(1);

    // Confirm Bravo removal on second click.
    await userEvent.click(within(householdsRegion).getByRole("button", { name: "Remove Bravo" }));
    expect(api.trips.removeCollaborator).toHaveBeenCalledTimes(1);
    expect(api.trips.removeCollaborator).toHaveBeenCalledWith("t-a", "hh-b");
    await waitFor(() =>
      expect(
        within(householdsRegion).queryByRole("button", { name: "Cancel" }),
      ).not.toBeInTheDocument(),
    );

    // Arm and cancel pending invite, then arm and confirm.
    await userEvent.click(
      within(householdsRegion).getByRole("button", { name: "Revoke Can view shared invite" }),
    );
    await userEvent.click(within(householdsRegion).getByRole("button", { name: "Cancel" }));
    expect(api.trips.revokeCollaboratorInvite).not.toHaveBeenCalled();

    await userEvent.click(
      within(householdsRegion).getByRole("button", { name: "Revoke Can view shared invite" }),
    );
    expect(api.trips.revokeCollaboratorInvite).not.toHaveBeenCalled();
    await userEvent.click(within(householdsRegion).getByRole("button", { name: "Revoke invite" }));
    expect(api.trips.revokeCollaboratorInvite).toHaveBeenCalledTimes(1);
    expect(api.trips.revokeCollaboratorInvite).toHaveBeenCalledWith("t-a", "inv-1");
  });

  it("requires two-step inline confirmation to remove an individual guest and supports cancel", async () => {
    const api = accessApi();
    api.trips.members = vi.fn(async () => [
      { userId: "u-1", email: "alex@example.com", role: "viewer" as const },
      { userId: "u-2", email: "pat@example.com", role: "editor" as const },
    ]) as never;
    api.trips.removeMember = vi.fn(async () => undefined);
    render(<TripAccessDialog trip={trip} api={api as never} onClose={() => {}} />);

    const guestsRegion = screen.getByRole("region", { name: "Individual guests" });
    await within(guestsRegion).findByText("alex@example.com");

    // First click arms Alex without calling removeMember.
    await userEvent.click(
      within(guestsRegion).getByRole("button", { name: "Remove alex@example.com" }),
    );
    expect(api.trips.removeMember).not.toHaveBeenCalled();
    expect(
      within(guestsRegion).getByText(
        /Removes trip access and deletes notification subscriptions for this trip\./,
      ),
    ).toBeInTheDocument();

    // Arming Pat disarms Alex (only one row armed at a time).
    await userEvent.click(
      within(guestsRegion).getByRole("button", { name: "Remove pat@example.com" }),
    );
    expect(within(guestsRegion).getAllByRole("button", { name: "Cancel" })).toHaveLength(1);
    expect(
      within(guestsRegion).getByRole("button", { name: "Remove alex@example.com" }),
    ).toBeInTheDocument();

    // Cancel disarms Pat with zero API calls.
    await userEvent.click(within(guestsRegion).getByRole("button", { name: "Cancel" }));
    expect(api.trips.removeMember).not.toHaveBeenCalled();
    expect(within(guestsRegion).queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();

    // Arm Alex and confirm removal.
    await userEvent.click(
      within(guestsRegion).getByRole("button", { name: "Remove alex@example.com" }),
    );
    expect(api.trips.removeMember).not.toHaveBeenCalled();
    const confirmGuestBtn = within(guestsRegion).getByRole("button", {
      name: "Remove alex@example.com",
    });
    expect(confirmGuestBtn).toHaveAccessibleDescription(
      "Removes trip access and deletes notification subscriptions for this trip.",
    );
    await userEvent.click(confirmGuestBtn);
    expect(api.trips.removeMember).toHaveBeenCalledTimes(1);
    expect(api.trips.removeMember).toHaveBeenCalledWith("t-a", "u-1");
    await waitFor(() =>
      expect(within(guestsRegion).queryByText("alex@example.com")).not.toBeInTheDocument(),
    );
  });

  it("handles Escape on inline confirm groups without closing Dialog and restores focus", async () => {
    const api = accessApi();
    api.trips.members = vi.fn(async () => [
      { userId: "u-1", email: "alex@example.com", role: "viewer" as const },
    ]) as never;
    const onClose = vi.fn();
    render(<TripAccessDialog trip={trip} api={api as never} onClose={onClose} />);
    await screen.findByText("alex@example.com");
    await screen.findByText("Bravo");

    const dialog = screen.getByRole("dialog");
    const guestsRegion = screen.getByRole("region", { name: "Individual guests" });
    const householdsRegion = screen.getByRole("region", { name: "Collaborating households" });

    // Mirror native <dialog> behavior: an un-prevented Escape dispatches `cancel`.
    const dispatchEscape = (target: HTMLElement) => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        fireEvent(target, event);
        if (!event.defaultPrevented) {
          dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
        }
      });
      return event;
    };

    // 1. Guest confirm group: Escape closes confirm, keeps dialog open, refocuses trash button.
    await userEvent.click(
      within(guestsRegion).getByRole("button", { name: "Remove alex@example.com" }),
    );
    const guestCancel = within(guestsRegion).getByRole("button", { name: "Cancel" });
    expect(guestCancel).toHaveFocus();
    const guestEsc = dispatchEscape(guestCancel);
    expect(guestEsc.defaultPrevented).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(within(guestsRegion).queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    expect(
      within(guestsRegion).getByRole("button", { name: "Remove alex@example.com" }),
    ).toHaveFocus();

    // 2. Pending invite confirm group: Escape closes confirm and refocuses Revoke button.
    await userEvent.click(
      within(householdsRegion).getByRole("button", { name: "Revoke Can view shared invite" }),
    );
    const inviteCancel = within(householdsRegion).getByRole("button", { name: "Cancel" });
    expect(inviteCancel).toHaveFocus();
    const inviteEsc = dispatchEscape(inviteCancel);
    expect(inviteEsc.defaultPrevented).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(
      within(householdsRegion).getByRole("button", { name: "Revoke Can view shared invite" }),
    ).toHaveFocus();

    // 3. Collaborating household confirm group: Escape closes confirm and refocuses trash button.
    await userEvent.click(within(householdsRegion).getByRole("button", { name: "Remove Bravo" }));
    const householdCancel = within(householdsRegion).getByRole("button", { name: "Cancel" });
    expect(householdCancel).toHaveFocus();
    const householdEsc = dispatchEscape(householdCancel);
    expect(householdEsc.defaultPrevented).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    const bravoArmBtn = within(householdsRegion).getByRole("button", { name: "Remove Bravo" });
    expect(bravoArmBtn).toHaveFocus();

    // Once no confirm is open, Escape is not prevented and closes the dialog.
    const closeEsc = dispatchEscape(bravoArmBtn);
    expect(closeEsc.defaultPrevented).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("manages focus on arm, cancel, and removal and announces removals via LiveAnnouncer", async () => {
    let householdsData = [
      {
        householdId: "hh-b",
        householdName: "Bravo",
        role: "contributor" as const,
        createdAt: "x",
      },
      {
        householdId: "hh-c",
        householdName: "Charlie",
        role: "viewer" as const,
        createdAt: "y",
      },
    ];
    let invitesData = [
      {
        id: "inv-1",
        tripId: "t-a",
        role: "viewer" as const,
        expiresAt: "2026-12-09T00:00:00.000Z",
        acceptedAt: null,
        acceptedByHouseholdId: null,
        revokedAt: null,
        createdAt: "x",
        status: "pending" as const,
      },
    ];
    const api = accessApi();
    api.trips.members = vi.fn(async () => [
      { userId: "u-1", email: "alex@example.com", role: "viewer" as const },
      { userId: "u-2", email: "pat@example.com", role: "editor" as const },
    ]) as never;
    api.trips.removeMember = vi.fn(async () => undefined);
    api.trips.collaborators = vi.fn(async () => ({
      households: householdsData,
      invites: invitesData,
    })) as never;
    api.trips.removeCollaborator = vi.fn(async (_tripId: string, hhId: string) => {
      householdsData = householdsData.filter((h) => h.householdId !== hhId);
    }) as never;
    api.trips.revokeCollaboratorInvite = vi.fn(async (_tripId: string, inviteId: string) => {
      invitesData = invitesData.filter((i) => i.id !== inviteId);
      return {} as never;
    }) as never;

    render(
      <LiveAnnouncerProvider>
        <TripAccessDialog trip={trip} api={api as never} onClose={() => {}} />
      </LiveAnnouncerProvider>,
    );

    const guestsRegion = screen.getByRole("region", { name: "Individual guests" });
    const householdsRegion = screen.getByRole("region", { name: "Collaborating households" });
    await within(guestsRegion).findByText("alex@example.com");
    await within(householdsRegion).findByText("Bravo");

    const politeRegion = () => {
      const statuses = screen.getAllByRole("status");
      expect(statuses).toHaveLength(1);
      expect(statuses[0]).toHaveClass("sr-only");
      return statuses[0]!;
    };

    // Guest: arm -> Cancel focused; Cancel -> arm button refocused.
    await userEvent.click(
      within(guestsRegion).getByRole("button", { name: "Remove alex@example.com" }),
    );
    expect(within(guestsRegion).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await userEvent.click(within(guestsRegion).getByRole("button", { name: "Cancel" }));
    expect(
      within(guestsRegion).getByRole("button", { name: "Remove alex@example.com" }),
    ).toHaveFocus();

    // Guest: remove first row -> focuses next row's arm button and announces removal.
    await userEvent.click(
      within(guestsRegion).getByRole("button", { name: "Remove alex@example.com" }),
    );
    await userEvent.click(
      within(guestsRegion).getByRole("button", { name: "Remove alex@example.com" }),
    );
    await waitFor(() =>
      expect(
        within(guestsRegion).getByRole("button", { name: "Remove pat@example.com" }),
      ).toHaveFocus(),
    );
    await waitFor(() => expect(politeRegion()).toHaveTextContent("Removed alex@example.com."));

    // Guest: remove last row -> focuses section heading "People with access".
    await userEvent.click(
      within(guestsRegion).getByRole("button", { name: "Remove pat@example.com" }),
    );
    await userEvent.click(
      within(guestsRegion).getByRole("button", { name: "Remove pat@example.com" }),
    );
    await waitFor(() => expect(within(guestsRegion).getByText("People with access")).toHaveFocus());
    await waitFor(() => expect(politeRegion()).toHaveTextContent("Removed pat@example.com."));

    // Collaborating household: remove Bravo -> focuses Charlie's arm button and announces removal.
    await userEvent.click(within(householdsRegion).getByRole("button", { name: "Remove Bravo" }));
    expect(within(householdsRegion).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await userEvent.click(within(householdsRegion).getByRole("button", { name: "Remove Bravo" }));
    await waitFor(() =>
      expect(
        within(householdsRegion).getByRole("button", { name: "Remove Charlie" }),
      ).toHaveFocus(),
    );
    await waitFor(() => expect(politeRegion()).toHaveTextContent("Removed Bravo."));

    // Collaborating household: remove last household -> focuses "Households on this trip" heading.
    await userEvent.click(within(householdsRegion).getByRole("button", { name: "Remove Charlie" }));
    await userEvent.click(within(householdsRegion).getByRole("button", { name: "Remove Charlie" }));
    await waitFor(() =>
      expect(within(householdsRegion).getByText("Households on this trip")).toHaveFocus(),
    );

    // Pending invite: revoke last invite -> focuses "Collaborating households" heading and announces.
    await userEvent.click(
      within(householdsRegion).getByRole("button", { name: "Revoke Can view shared invite" }),
    );
    expect(within(householdsRegion).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await userEvent.click(within(householdsRegion).getByRole("button", { name: "Revoke invite" }));
    await waitFor(() =>
      expect(within(householdsRegion).getByText("Collaborating households")).toHaveFocus(),
    );
    await waitFor(() =>
      expect(politeRegion()).toHaveTextContent("Removed can view shared invite."),
    );
  });

  it("clears armed confirm state even if reload() fails after a successful removal", async () => {
    const api = accessApi();
    let calls = 0;
    api.trips.collaborators = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          households: [
            {
              householdId: "hh-b",
              householdName: "Bravo",
              role: "contributor" as const,
              createdAt: "x",
            },
          ],
          invites: [],
        };
      }
      throw new ApiError("reload failed", 500);
    }) as never;

    render(<TripAccessDialog trip={trip} api={api as never} onClose={() => {}} />);
    const householdsRegion = screen.getByRole("region", { name: "Collaborating households" });
    await within(householdsRegion).findByText("Bravo");

    await userEvent.click(within(householdsRegion).getByRole("button", { name: "Remove Bravo" }));
    await userEvent.click(within(householdsRegion).getByRole("button", { name: "Remove Bravo" }));

    expect(api.trips.removeCollaborator).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(within(householdsRegion).getByRole("alert")).toHaveTextContent(
        /Something went wrong reaching Travel HQ/i,
      ),
    );
    expect(
      within(householdsRegion).queryByRole("button", { name: "Cancel" }),
    ).not.toBeInTheDocument();
    expect(within(householdsRegion).queryByText("Bravo")).not.toBeInTheDocument();
  });

  it("resets Copy feedback to Copy after 2 seconds and clears timers on unmount", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const api = accessApi();
    const { unmount } = render(
      <TripAccessDialog trip={trip} api={api as never} onClose={() => {}} />,
    );
    await screen.findByText("Bravo");

    // Mint a household invite link first (while real timers are active for async userEvent).
    const createBtn = screen.getByRole("button", { name: /Create invite link/ });
    await userEvent.click(createBtn);
    await screen.findByLabelText("Household invite link");
    await waitFor(() => expect(createBtn).toBeEnabled());

    vi.useFakeTimers();
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    const guestCopyBtn = within(
      screen.getByRole("region", { name: "Individual guests" }),
    ).getByRole("button", { name: /Copy/ });
    const householdCopyBtn = within(
      screen.getByRole("region", { name: "Collaborating households" }),
    ).getByRole("button", { name: /Copy/ });

    await act(async () => {
      fireEvent.click(guestCopyBtn);
      fireEvent.click(householdCopyBtn);
      await Promise.resolve();
    });
    expect(guestCopyBtn).toHaveTextContent("Copied");
    expect(householdCopyBtn).toHaveTextContent("Copied");

    act(() => {
      vi.advanceTimersByTime(1999);
    });
    expect(guestCopyBtn).toHaveTextContent("Copied");
    expect(householdCopyBtn).toHaveTextContent("Copied");

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(guestCopyBtn).toHaveTextContent("Copy");
    expect(householdCopyBtn).toHaveTextContent("Copy");

    // Re-trigger and unmount before timer fires: both copy timers must be cleared.
    clearSpy.mockClear();
    await act(async () => {
      fireEvent.click(guestCopyBtn);
      fireEvent.click(householdCopyBtn);
      await Promise.resolve();
    });
    unmount();
    expect(clearSpy).toHaveBeenCalledTimes(2);
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    clearSpy.mockRestore();
  });

  it("disables mutation controls and announces the offline notice via LiveAnnouncer without extra role='status'", async () => {
    const api = accessApi();
    api.trips.members = vi.fn(async () => [
      { userId: "u-1", email: "alex@example.com", role: "viewer" as const },
    ]) as never;
    render(
      <LiveAnnouncerProvider>
        <TripAccessDialog trip={trip} api={api as never} onClose={() => {}} />
      </LiveAnnouncerProvider>,
    );
    await screen.findByText("alex@example.com");
    await screen.findByText("Bravo");

    act(() => {
      markOffline();
    });

    const visibleNotice = screen.getByText(/You are offline\. Reconnect to invite/i);
    expect(visibleNotice).toBeInTheDocument();
    expect(visibleNotice).not.toHaveAttribute("role");

    const statusRegions = screen.getAllByRole("status");
    expect(statusRegions).toHaveLength(1);
    expect(statusRegions[0]).toHaveClass("sr-only");
    await waitFor(() => expect(statusRegions[0]).toHaveTextContent(/You are offline/i));

    expect(screen.getByRole("button", { name: /Invite/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove alex@example.com" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Create invite link/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Revoke Can view shared invite" })).toBeDisabled();
    expect(screen.getByLabelText("Access for Bravo")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove Bravo" })).toBeDisabled();
  });

  it("on a trip another household owns, offers only Leave -- behind a second click", async () => {
    const api = accessApi();
    const onLeft = vi.fn();
    const shared: Trip = {
      ...trip,
      isSharedTrip: true,
      ownerHouseholdName: "Alpha",
      viewerHouseholdId: "hh-b",
      viewerHouseholdName: "Bravo",
      collaboratorRole: "contributor",
    };
    render(
      <TripAccessDialog trip={shared} api={api as never} onClose={() => {}} onLeft={onLeft} />,
    );
    expect(screen.getByText(/Alpha shared this trip with Bravo/)).toBeInTheDocument();
    expect(api.trips.members).not.toHaveBeenCalled();
    expect(api.trips.collaborators).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: /Leave shared trip/ }));
    expect(api.trips.removeCollaborator).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: /Yes, leave shared trip/ }));
    expect(api.trips.removeCollaborator).toHaveBeenCalledWith("t-a", "hh-b");
    await waitFor(() => expect(onLeft).toHaveBeenCalled());
  });
});

describe("/trip-invite landing", () => {
  it("reads the fragment and wipes it from history at once", () => {
    const replaceState = vi.fn();
    const token = takeTripInviteToken(
      { pathname: "/trip-invite", hash: "#tok_ABC-123" } as Location,
      { state: null, replaceState } as unknown as History,
    );
    expect(token).toBe("tok_ABC-123");
    expect(replaceState).toHaveBeenCalledWith(null, "", "/trip-invite");
    window.history.pushState(null, "", "/trip-invite#real-trip-token");
    expect(takeTripInviteToken()).toBe("real-trip-token");
    expect(window.location.hash).toBe("");
    window.history.pushState(null, "", "/");
    expect(
      takeTripInviteToken(
        { pathname: "/invite", hash: "#x" } as Location,
        { state: null, replaceState } as unknown as History,
      ),
    ).toBeNull();
  });

  const preview = {
    tripTitle: "Lisbon",
    destination: "Lisbon",
    startsOn: null,
    endsOn: null,
    ownerHouseholdName: "Alpha",
    role: "contributor" as const,
    expiresAt: "x",
  };

  it("previews, then joins only on Accept, posting the token in the body", async () => {
    const redeem = vi.fn(async () => ({ tripId: "t-a", role: "contributor" as const }));
    const previewFn = vi.fn(async () => preview);
    const navigate = vi.fn();
    render(
      <TripInviteLanding
        token="tok-1"
        householdName="Bravo"
        api={{ tripInvites: { preview: previewFn, redeem } } as never}
        navigate={navigate}
      />,
    );
    expect(await screen.findByText("Join “Lisbon”")).toBeInTheDocument();
    expect(previewFn).toHaveBeenCalledWith("tok-1");
    expect(redeem).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Accept for Bravo" }));
    expect(redeem).toHaveBeenCalledWith("tok-1");
    expect(navigate).toHaveBeenCalledWith("/trips/t-a");
  });

  it("tells a non-owner to ask an owner", async () => {
    const redeem = vi.fn(async () => {
      throw new ApiError("403", 403);
    });
    render(
      <TripInviteLanding
        token="tok-1"
        householdName="Bravo"
        api={{ tripInvites: { preview: async () => preview, redeem } } as never}
      />,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Accept for Bravo" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Only an owner of your household/);
  });

  it("shows a signed-in recovery screen when token is null and explains an invalid link", async () => {
    const { unmount } = render(<TripInviteLanding token={null} />);
    expect(screen.getByRole("heading", { name: "You're signed in" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      /original trip invite tab should update automatically/i,
    );
    expect(screen.getByRole("link", { name: "Go to Trips" })).toHaveAttribute("href", "/trips");
    unmount();
    render(
      <TripInviteLanding
        token="tok-x"
        api={
          {
            tripInvites: {
              preview: async () => {
                throw new ApiError("404", 404);
              },
              redeem: vi.fn(),
            },
          } as never
        }
      />,
    );
    expect(await screen.findByText("This trip invite is no longer valid")).toBeInTheDocument();
  });
});

describe("CostAnalysisTab split", () => {
  it("separates Your household costs from Shared trip costs", () => {
    const rollup: TripRollup = {
      bookedCents: 40_000,
      plannedCents: 0,
      totalCents: 40_000,
      draftCount: 0,
      points: [],
      shared: {
        bookedCents: 7_000,
        plannedCents: 0,
        totalCents: 7_000,
        households: [{ householdId: "hh-b", householdName: "Bravo", totalCents: 7_000 }],
      },
    };
    render(
      <CostAnalysisTab
        trip={trip}
        rollup={rollup}
        bookings={[
          booking({ id: "own", title: "Our hotel", costCents: 40_000 }),
          booking({
            id: "theirs",
            title: "Their tour",
            costCents: 7_000,
            ownedByViewer: false,
            ownerHouseholdName: "Bravo",
          }),
        ]}
      />,
    );
    expect(screen.getByText("Your household costs")).toBeInTheDocument();
    expect(screen.getByText("Your household total")).toBeInTheDocument();
    const shared = screen.getByRole("region", { name: "Shared trip costs" });
    expect(within(shared).getByText(/Bravo: \$70\.00/)).toBeInTheDocument();
    expect(within(shared).getByText("Their tour")).toBeInTheDocument();
    const summary = screen.getByRole("region", { name: "Trip cost summary" });
    expect(within(summary).queryByText("$470.00")).toBeNull();
  });

  it("keeps the single-household view unchanged", () => {
    render(
      <CostAnalysisTab
        trip={{ ...trip, collaboratingHouseholdCount: 0 }}
        rollup={{ bookedCents: 1000, plannedCents: 0, totalCents: 1000, draftCount: 0, points: [] }}
        bookings={[booking({})]}
      />,
    );
    expect(screen.getByText("Total trip cost")).toBeInTheDocument();
    expect(screen.queryByText("Your household costs")).toBeNull();
  });
});

describe("BookingDialog on a collaborative trip", () => {
  it("defaults new bookings to Private and sends what the slider says", async () => {
    const createBooking = vi.fn(async (_tripId: string, _input: unknown) => ({ id: "b9" }));
    const api = {
      trips: { createBooking },
      bookings: { assignPerson: vi.fn(), update: vi.fn() },
      cards: { list: vi.fn(async () => []) },
    };
    render(
      <BookingDialog
        trip={trip}
        people={[]}
        cards={[]}
        api={api as never}
        collaborative
        householdName="Alpha"
        onSaved={() => {}}
        onClose={() => {}}
      />,
    );
    expect(screen.getByRole("switch")).toHaveTextContent("Private · Only Alpha");
    await userEvent.type(screen.getByLabelText("Title"), "DL2214 BOI → LIS");
    await userEvent.type(screen.getByLabelText(/Airline/), "Delta");
    await userEvent.type(screen.getByLabelText(/Flight number/), "2214");
    await userEvent.type(screen.getByLabelText("From"), "BOI");
    await userEvent.type(screen.getByLabelText("To"), "LIS");
    await userEvent.click(screen.getByRole("switch"));
    await userEvent.click(screen.getByLabelText("Share cost"));
    await userEvent.click(screen.getByRole("button", { name: /save booking/i }));
    await waitFor(() => expect(createBooking).toHaveBeenCalled());
    expect(createBooking.mock.calls[0]![1]).toMatchObject({
      visibility: "shared",
      shareCost: true,
      shareConfirmation: false,
    });
  });

  it("shows no slider on a single-household trip", () => {
    render(
      <BookingDialog
        trip={trip}
        people={[]}
        cards={[]}
        api={{} as never}
        onSaved={() => {}}
        onClose={() => {}}
      />,
    );
    expect(screen.queryByRole("switch")).toBeNull();
  });
});

describe("cancellation radar", () => {
  it("skips another household's shared bookings", () => {
    const now = new Date("2026-12-01T00:00:00.000Z");
    const base = {
      cancelBy: "2026-12-05T00:00:00.000Z",
      cancelByTz: "UTC",
      startsAt: "2026-12-10T00:00:00.000Z",
    };
    const entries = radarEntries(
      [trip],
      {
        "t-a": [
          booking({ id: "mine", ...base }),
          booking({ id: "theirs", ownedByViewer: false, ...base }),
        ],
      },
      now,
      "2026-12-01",
    );
    expect(entries.map((e) => e.booking.id)).toEqual(["mine"]);
  });
});

describe("DecisionBoard on a collaborative trip", () => {
  const option = (overrides: Record<string, unknown>) => ({
    id: "o",
    title: "Option",
    kind: "other",
    details: {},
    status: "open",
    cost_cents: 15000,
    points_used: 0,
    points_program: null,
    cash_comparable_cents: null,
    credit_perk_id: null,
    location: null,
    starts_at: null,
    starts_at_tz: null,
    ends_at: null,
    ends_at_tz: null,
    netCents: 15000,
    cpp: null,
    votes: [],
    ownedByViewer: true,
    visibility: "private",
    share_cost: false,
    ...overrides,
  });

  it("hides unshared costs, names the owner, and gives the slider only to the owner", async () => {
    const action = vi.fn(async () => undefined);
    const groups = [
      {
        id: "g",
        trip_id: "t-a",
        title: "Hotel",
        status: "open",
        booking_id: null,
        options: [
          option({ id: "mine", title: "Our pick" }),
          option({
            id: "theirs",
            title: "Their pick",
            ownedByViewer: false,
            owner_household_name: "Bravo",
            visibility: "shared",
            cost_cents: null,
            points_used: null,
            netCents: null,
          }),
        ],
      },
    ];
    const api = {
      decisions: { list: vi.fn(async () => groups), action },
      cards: { list: vi.fn(async () => []) },
    };
    render(
      <DecisionBoard
        tripId="t-a"
        api={api as never}
        canWrite
        onChanged={() => {}}
        collaborative
        householdName="Alpha"
        moderator={false}
      />,
    );
    expect(await screen.findByText("Shared by Bravo")).toBeInTheDocument();
    expect(screen.getByText("Cost not shared")).toBeInTheDocument();
    expect(screen.queryByText("Choose Their pick")).toBeNull();
    expect(screen.getByText("Choose Our pick")).toBeInTheDocument();
    // One slider on the owned option, one in the add-option form.
    const switches = screen.getAllByRole("switch");
    expect(switches).toHaveLength(2);
    await userEvent.click(switches[0]!);
    expect(action).toHaveBeenCalledWith("t-a", "/g/options/mine/sharing", "PUT", {
      visibility: "shared",
      share_cost: false,
    });
  });
});

describe("review finding 10: the sharing switch follows refreshed server state", () => {
  it("re-renders the same booking id with new server privacy and submits from it", async () => {
    const setSharing = vi.fn(async (_id: string, s: Sharing) =>
      booking({ ...s, ownedByViewer: true }),
    );
    const api = { bookings: { setSharing } } as never;
    const shared = booking({
      visibility: "shared",
      shareCost: true,
      shareConfirmation: true,
      ownedByViewer: true,
    });
    const { rerender } = render(
      <BookingSharingControl booking={shared} api={api} householdName="Alpha" canWrite />,
    );
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByLabelText("Share confirmation #")).toBeChecked();

    // A reload: the trip household moderated it back to Private.
    rerender(
      <BookingSharingControl
        booking={booking({
          visibility: "private",
          shareCost: false,
          shareConfirmation: false,
          ownedByViewer: true,
        })}
        api={api}
        householdName="Alpha"
        canWrite
      />,
    );
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false");
    // A Private card trades the share boxes for its "Private to" note.
    expect(screen.queryByLabelText("Share cost")).toBeNull();
    expect(screen.getByText(/Private to/)).toHaveTextContent("Private to Alpha");

    // The next click starts from the SERVER state, not the stale flags.
    await userEvent.click(screen.getByRole("switch"));
    expect(setSharing).toHaveBeenLastCalledWith("b1", {
      visibility: "shared",
      shareCost: false,
      shareConfirmation: false,
    });
  });

  it("applies the canonical booking the server returns", async () => {
    // The server refuses to share the cost (e.g. normalizes it away).
    const setSharing = vi.fn(async () =>
      booking({ visibility: "shared", shareCost: false, shareConfirmation: false }),
    );
    render(
      <BookingSharingControl
        booking={booking({ visibility: "shared", shareCost: false, ownedByViewer: true })}
        api={{ bookings: { setSharing } } as never}
        householdName="Alpha"
        canWrite
      />,
    );
    await userEvent.click(screen.getByLabelText("Share cost"));
    await waitFor(() => expect(setSharing).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByLabelText("Share cost")).not.toBeChecked());
  });
});

describe("review finding 9: a trip invite survives signing in", () => {
  function memoryStorage(): Storage {
    const map = new Map<string, string>();
    return {
      get length() {
        return map.size;
      },
      clear: () => map.clear(),
      getItem: (k: string) => map.get(k) ?? null,
      key: (i: number) => [...map.keys()][i] ?? null,
      removeItem: (k: string) => void map.delete(k),
      setItem: (k: string, v: string) => void map.set(k, String(v)),
    };
  }

  it("keeps the token tab-scoped across a signed-out round trip, then clears it on redemption", async () => {
    window.sessionStorage.clear();
    const localBefore = JSON.stringify({ ...window.localStorage });
    // 1. The link is opened while signed out.
    window.history.pushState(null, "", "/trip-invite#secret-trip-token-123");
    expect(takeTripInviteToken()).toBe("secret-trip-token-123");
    expect(window.location.hash).toBe("");
    expect(window.sessionStorage.getItem(PENDING_TRIP_INVITE_KEY)).toContain(
      "secret-trip-token-123",
    );
    expect(JSON.stringify({ ...window.localStorage })).toBe(localBefore);

    // 2. Signed out: the sign-in link returns to /trip-invite and never carries the token.
    const unauthorized = () =>
      Promise.reject(new ApiError("401", 401, "Unauthorized", undefined, "google"));
    const authApi = {
      me: unauthorized,
      households: { list: unauthorized, select: unauthorized, create: unauthorized },
    };
    const { unmount } = render(
      <IdentityProvider api={authApi as never}>
        <AuthGate api={authApi as never}>
          <p>app</p>
        </AuthGate>
      </IdentityProvider>,
    );
    const link = await screen.findByRole("link", { name: "Continue with Google" });
    expect(link.getAttribute("href")).toBe(
      `/auth/google/start?next=${encodeURIComponent("/trip-invite")}`,
    );
    expect(link.getAttribute("href")).not.toContain("secret");
    unmount();

    // 3. Back from Google, signed in, on /trip-invite with no fragment.
    window.history.pushState(null, "", "/trip-invite");
    const restored = takeTripInviteToken();
    expect(restored).toBe("secret-trip-token-123");
    const redeem = vi.fn(async () => ({ tripId: "t-a", role: "contributor" as const }));
    const navigate = vi.fn();
    render(
      <TripInviteLanding
        token={restored}
        householdName="Bravo"
        api={
          {
            tripInvites: {
              preview: async () => ({
                tripTitle: "Lisbon",
                destination: null,
                startsOn: null,
                endsOn: null,
                ownerHouseholdName: "Alpha",
                role: "contributor" as const,
                expiresAt: "x",
              }),
              redeem,
            },
          } as never
        }
        navigate={navigate}
      />,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Accept for Bravo" }));
    expect(redeem).toHaveBeenCalledWith("secret-trip-token-123");
    expect(window.sessionStorage.getItem(PENDING_TRIP_INVITE_KEY)).toBeNull();
    window.history.pushState(null, "", "/");
  });

  it("expires, and is cleared when abandoned or invalid", async () => {
    const storage = memoryStorage();
    const hist = { state: null, replaceState: vi.fn() } as unknown as History;
    expect(
      takeTripInviteToken(
        { pathname: "/trip-invite", hash: "#tok-abc" } as Location,
        hist,
        storage,
        1_000,
      ),
    ).toBe("tok-abc");
    expect(
      takeTripInviteToken({ pathname: "/trip-invite", hash: "" } as Location, hist, storage, 2_000),
    ).toBe("tok-abc");
    expect(
      takeTripInviteToken(
        { pathname: "/trip-invite", hash: "" } as Location,
        hist,
        storage,
        1_000 + PENDING_TRIP_INVITE_TTL_MS + 1,
      ),
    ).toBeNull();
    expect(storage.getItem(PENDING_TRIP_INVITE_KEY)).toBeNull();
    // Other pages never read it.
    takeTripInviteToken(
      { pathname: "/trip-invite", hash: "#tok-def" } as Location,
      hist,
      storage,
      1_000,
    );
    expect(
      takeTripInviteToken({ pathname: "/trips", hash: "" } as Location, hist, storage, 1_000),
    ).toBeNull();

    // Abandoned ("Not now").
    window.sessionStorage.setItem(
      PENDING_TRIP_INVITE_KEY,
      JSON.stringify({ token: "t", expiresAt: Date.now() + 60_000 }),
    );
    const navigate = vi.fn();
    const preview = async () => ({
      tripTitle: "Lisbon",
      destination: null,
      startsOn: null,
      endsOn: null,
      ownerHouseholdName: "Alpha",
      role: "viewer" as const,
      expiresAt: "x",
    });
    const { unmount } = render(
      <TripInviteLanding
        token="t"
        api={{ tripInvites: { preview, redeem: vi.fn() } } as never}
        navigate={navigate}
      />,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Not now" }));
    expect(window.sessionStorage.getItem(PENDING_TRIP_INVITE_KEY)).toBeNull();
    expect(navigate).toHaveBeenCalledWith("/");
    unmount();

    // Invalid.
    window.sessionStorage.setItem(
      PENDING_TRIP_INVITE_KEY,
      JSON.stringify({ token: "t", expiresAt: Date.now() + 60_000 }),
    );
    render(
      <TripInviteLanding
        token="t"
        api={
          {
            tripInvites: {
              preview: async () => {
                throw new ApiError("404", 404);
              },
              redeem: vi.fn(),
            },
          } as never
        }
      />,
    );
    expect(await screen.findByText("This trip invite is no longer valid")).toBeInTheDocument();
    expect(window.sessionStorage.getItem(PENDING_TRIP_INVITE_KEY)).toBeNull();
  });
});

describe("re-review 4: optimistic sharing state never resurrects after refreshes", () => {
  const props = (over: Partial<Booking>) => ({
    booking: booking({ ownedByViewer: true, ...over }),
    householdName: "Alpha",
    canWrite: true,
  });

  it("Shared -> local unshare -> refresh Private -> refresh Shared shows Shared", async () => {
    const setSharing = vi.fn(async (_id: string, s: Sharing) =>
      booking({ ...s, ownedByViewer: true }),
    );
    const api = { bookings: { setSharing } } as never;
    const sharedState = {
      visibility: "shared" as const,
      shareCost: true,
      shareConfirmation: false,
    };
    const { rerender } = render(<BookingSharingControl {...props(sharedState)} api={api} />);
    await userEvent.click(screen.getByRole("switch"));
    await waitFor(() => expect(setSharing).toHaveBeenCalled());
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false");

    rerender(
      <BookingSharingControl
        {...props({ visibility: "private", shareCost: false, shareConfirmation: false })}
        api={api}
      />,
    );
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false");

    rerender(<BookingSharingControl {...props(sharedState)} api={api} />);
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByLabelText("Share cost")).toBeChecked();
  });

  it("ignores a setSharing response that arrives after the props refreshed", async () => {
    let resolve!: (b: Booking) => void;
    const setSharing = vi.fn(
      () =>
        new Promise<Booking>((r) => {
          resolve = r;
        }),
    );
    const api = { bookings: { setSharing } } as never;
    const { rerender } = render(
      <BookingSharingControl {...props({ visibility: "private" })} api={api} />,
    );
    await userEvent.click(screen.getByRole("switch"));
    // A refresh lands first: someone else shared it with the cost.
    rerender(
      <BookingSharingControl {...props({ visibility: "shared", shareCost: true })} api={api} />,
    );
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "true");
    // Then the stale response arrives.
    resolve(booking({ visibility: "shared", shareCost: false, shareConfirmation: false }));
    await waitFor(() => expect(screen.getByRole("switch")).not.toBeDisabled());
    expect(screen.getByLabelText("Share cost")).toBeChecked();
  });
});

describe("final review 4: a same-value refresh still invalidates a stale in-flight response", () => {
  it("Private -> share (delayed) -> moderator unshares -> refresh is Private again -> stale Shared response is ignored", async () => {
    let resolve!: (b: Booking) => void;
    const setSharing = vi.fn(
      () =>
        new Promise<Booking>((r) => {
          resolve = r;
        }),
    );
    const api = { bookings: { setSharing } } as never;
    const priv = booking({
      visibility: "private",
      shareCost: false,
      shareConfirmation: false,
      ownedByViewer: true,
    });
    const { rerender } = render(
      <BookingSharingControl
        booking={priv}
        api={api}
        householdName="Alpha"
        canWrite
        refreshVersion={1}
      />,
    );
    await userEvent.click(screen.getByRole("switch"));
    expect(setSharing).toHaveBeenCalledWith("b1", {
      visibility: "shared",
      shareCost: false,
      shareConfirmation: false,
    });
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "true");

    // The share committed, a moderator un-shared it, and the parent's reload
    // came back with the SAME values the control started from.
    rerender(
      <BookingSharingControl
        booking={booking({
          visibility: "private",
          shareCost: false,
          shareConfirmation: false,
          ownedByViewer: true,
        })}
        api={api}
        householdName="Alpha"
        canWrite
        refreshVersion={2}
      />,
    );
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false");

    // The delayed response for the superseded share finally lands.
    resolve(
      booking({
        visibility: "shared",
        shareCost: false,
        shareConfirmation: false,
        ownedByViewer: true,
      }),
    );
    await waitFor(() => expect(screen.getByRole("switch")).not.toBeDisabled());
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "false");
  });

  it("without a refresh, the canonical response is still applied", async () => {
    let resolve!: (b: Booking) => void;
    const setSharing = vi.fn(
      () =>
        new Promise<Booking>((r) => {
          resolve = r;
        }),
    );
    render(
      <BookingSharingControl
        booking={booking({ visibility: "private", ownedByViewer: true })}
        api={{ bookings: { setSharing } } as never}
        householdName="Alpha"
        canWrite
        refreshVersion={1}
      />,
    );
    await userEvent.click(screen.getByRole("switch"));
    resolve(
      booking({
        visibility: "shared",
        shareCost: false,
        shareConfirmation: false,
        ownedByViewer: true,
      }),
    );
    await waitFor(() => expect(screen.getByRole("switch")).not.toBeDisabled());
    expect(screen.getByRole("switch")).toHaveAttribute("aria-checked", "true");
  });
});
