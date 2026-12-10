import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IdentityProvider } from "../../../src/client/api/identity.js";
import type { api as defaultApi } from "../../../src/client/api/client.js";
import type { Booking, HouseholdSettings, Person, Trip } from "../../../src/client/api/types.js";
import { BookingDialog } from "../../../src/client/trip/BookingDialog.js";
import { TripForm } from "../../../src/client/components/TripForm.js";
import { CardForm } from "../../../src/client/cards/CardForm.js";
import { PersonForm } from "../../../src/client/components/PersonForm.js";
import {
  PersonDetailFields,
  usePersonFields,
} from "../../../src/client/components/PersonFields.js";
import { Me } from "../../../src/client/pages/Me.js";
import { Settings } from "../../../src/client/pages/Settings.js";
import { NotificationsCard } from "../../../src/client/settings/NotificationsCard.js";
import { TripAccessDialog } from "../../../src/client/trip/TripAccessDialog.js";
import { HouseholdAdmin } from "../../../src/client/household/HouseholdAdmin.js";
import { HouseholdMembers } from "../../../src/client/household/HouseholdMembers.js";
import { InstanceInvitesCard } from "../../../src/client/household/InstanceInvitesCard.js";

const LABELABLE_TAGS = new Set([
  "INPUT",
  "SELECT",
  "TEXTAREA",
  "BUTTON",
  "METER",
  "OUTPUT",
  "PROGRESS",
]);

function assertValidLabels(container: HTMLElement) {
  const labels = Array.from(container.querySelectorAll("label"));
  for (const label of labels) {
    const htmlFor = label.getAttribute("for");
    if (htmlFor !== null) {
      const target = container.ownerDocument.getElementById(htmlFor);
      expect(target, `<label htmlFor="${htmlFor}"> must resolve to an element`).not.toBeNull();
      expect(
        LABELABLE_TAGS.has(target!.tagName),
        `<label htmlFor="${htmlFor}"> must target a labelable control, got <${target!.tagName}>`,
      ).toBe(true);
    }
    const inputs = label.querySelectorAll("input, select, textarea");
    const buttons = label.querySelectorAll("button");
    expect(
      inputs.length > 0 && buttons.length > 0,
      `<label> must not wrap both an input and a button: "${label.textContent?.trim()}"`,
    ).toBe(false);
  }
}

function assertAllFieldHintsLinked(container: HTMLElement) {
  const hints = Array.from(container.querySelectorAll<HTMLElement>(".field-hint"));
  expect(hints.length).toBeGreaterThan(0);
  const describedByIds = new Set(
    Array.from(container.querySelectorAll("[aria-describedby]"))
      .flatMap((el) => (el.getAttribute("aria-describedby") ?? "").split(/\s+/))
      .filter(Boolean),
  );
  for (const hint of hints) {
    expect(hint.id, `field-hint "${hint.textContent?.trim()}" must have an id`).toBeTruthy();
    expect(
      describedByIds.has(hint.id),
      `field-hint "${hint.textContent?.trim()}" (id=${hint.id}) must be referenced by aria-describedby`,
    ).toBe(true);
  }
}

const TRIP: Trip = {
  id: "t1",
  title: "Sonoma",
  destination: "Healdsburg",
  startsOn: "2026-06-01",
  endsOn: "2026-06-05",
  notes: null,
  photoUrl: null,
  status: "planning",
  collaboratingHouseholdCount: 1,
};

const PERSON: Person = {
  id: "p1",
  displayName: "Ava",
  dob: "2008-04-02",
  email: "ava@example.com",
  phone: "+1 555 0100",
  notes: null,
  passportExpiry: null,
  passportCountry: null,
  passportNumberMasked: null,
  driverLicenseExpiry: null,
  driverLicenseJurisdiction: null,
  driverLicenseNumberMasked: null,
  knownTravelerNumberMasked: null,
  redressNumberMasked: null,
};

const BOOKING: Booking = {
  id: "b1",
  tripId: "t1",
  kind: "flight",
  title: "Outbound",
  status: "booked",
  startsAt: "2026-06-01T15:00:00Z",
  startsAtTz: "America/Los_Angeles",
  endsAt: "2026-06-01T17:00:00Z",
  endsAtTz: "America/Los_Angeles",
  location: null,
  costCents: null,
  confirmationNumberMasked: "•••123",
  details: { carrier: "Alaska", flightNumber: "123", originIata: "BOI", destinationIata: "STS" },
  personIds: ["p1"],
  reminderMode: "custom",
  reminderLeadMinutes: 60,
  cancelBy: null,
  cancelByTz: null,
  refundability: null,
  cancellationTerms: null,
  paidWithCardId: null,
  sourceInboundEmailId: null,
  pointsUsed: null,
  pointsProgram: null,
};

const SETTINGS: HouseholdSettings = {
  forwardAddress: "amber-otter@thetravelhq.app",
  senderAllowlist: ["ava@example.com"],
  aiModel: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  aiMaxTokens: 4096,
  aiProvider: "workers-ai",
  anthropicModel: "claude-sonnet-4-5",
  anthropicKeyConfigured: true,
  extractionInstructions: "",
};

function makeOwnerApi(overrides: Record<string, unknown> = {}): typeof defaultApi {
  return {
    me: vi.fn().mockResolvedValue({
      userId: "u1",
      email: "owner@example.com",
      householdId: "hh1",
      householdName: "Smiths",
      role: "owner",
      authMode: "google",
      instanceAdmin: true,
    }),
    households: {
      list: vi.fn().mockResolvedValue([{ id: "hh1", name: "Smiths", role: "owner", active: true }]),
      select: vi.fn(),
    },
    billing: {
      status: vi.fn().mockResolvedValue({
        plan: "pro",
        billingEnforced: false,
        features: {},
      }),
    },
    people: {
      me: vi.fn().mockResolvedValue(PERSON),
      create: vi.fn(),
      update: vi.fn(),
      reveal: vi.fn(),
    },
    cards: {
      list: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
      update: vi.fn(),
    },
    trips: {
      create: vi.fn(),
      update: vi.fn(),
      createBooking: vi.fn(),
      members: vi.fn().mockResolvedValue([]),
      collaborators: vi.fn().mockResolvedValue({ households: [], invites: [] }),
      createCollaboratorInvite: vi.fn().mockResolvedValue({
        id: "inv1",
        url: "https://travel.example/trip-invite/tok",
        role: "contributor",
        status: "pending",
        expiresAt: "2026-07-01T00:00:00Z",
      }),
      invite: vi.fn(),
      removeMember: vi.fn(),
      revokeCollaboratorInvite: vi.fn(),
      setCollaboratorRole: vi.fn(),
      removeCollaborator: vi.fn(),
    },
    bookings: {
      update: vi.fn(),
      assignPerson: vi.fn(),
      unassignPerson: vi.fn(),
      setSharing: vi.fn(),
    },
    settings: {
      get: vi.fn().mockResolvedValue(SETTINGS),
      update: vi.fn(),
      aiModels: vi.fn().mockResolvedValue({
        models: [{ name: SETTINGS.aiModel, description: "Default model" }],
      }),
      aiUsage: vi
        .fn()
        .mockResolvedValue({ monthly: 1, monthlyLimit: 100, daily: 1, dailyLimit: 20 }),
      regenerateForwardAddress: vi.fn(),
      testExtraction: vi.fn(),
    },
    inboundEmails: {
      list: vi.fn().mockResolvedValue([]),
    },
    audit: {
      reveals: vi.fn().mockResolvedValue([
        {
          id: "a1",
          at: "2026-06-01T12:00:00Z",
          actorEmail: "owner@example.com",
          field: "passport_number",
          subjectType: "person",
          subjectId: "p1",
        },
      ]),
    },
    notifications: {
      preferences: vi.fn().mockResolvedValue({
        vapidPublicKey: null,
        preferences: {
          digestEnabled: false,
          digestSendTime: "08:00",
          remindersEnabled: true,
          reminderLeadMinutes: 60,
        },
        timezone: { timezone: "America/Los_Angeles", source: "manual" },
      }),
      devices: vi.fn().mockResolvedValue({ devices: [] }),
      update: vi.fn(),
      setTimezone: vi.fn(),
      test: vi.fn(),
      removeDevice: vi.fn(),
    },
    household: {
      current: vi.fn().mockResolvedValue({ id: "hh1", name: "Smiths" }),
      members: vi.fn().mockResolvedValue([]),
      invite: vi.fn(),
      rename: vi.fn(),
      delete: vi.fn(),
      invites: {
        list: vi.fn().mockResolvedValue([]),
        create: vi.fn(),
        revoke: vi.fn(),
      },
    },
    instanceInvites: {
      list: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
      revoke: vi.fn(),
    },
    calendarFeeds: {
      list: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
      revoke: vi.fn(),
    },
    ...overrides,
  } as unknown as typeof defaultApi;
}

function PersonDetailFieldsHarness() {
  const fields = usePersonFields(PERSON);
  return <PersonDetailFields idPrefix="test" fields={fields} />;
}

describe("Form accessibility wiring", () => {
  it("BookingDialog wires required, aria-invalid, aria-describedby, focus, and valid labels", async () => {
    const user = userEvent.setup();
    const api = makeOwnerApi();
    const { container } = render(
      <BookingDialog
        trip={TRIP}
        people={[PERSON]}
        collaborative
        householdName="Smiths"
        api={api}
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    assertValidLabels(container);
    expect(screen.getByRole("group", { name: "Who's on it" }).tagName).toBe("FIELDSET");
    expect(screen.getByRole("group", { name: "Who can see this" }).tagName).toBe("FIELDSET");
    expect(screen.getByRole("radiogroup", { name: "Status" })).toHaveAttribute("aria-labelledby");

    const title = screen.getByLabelText("Title");
    const airline = screen.getByLabelText("Airline");
    const flightNo = screen.getByLabelText("Flight number");
    const from = screen.getByLabelText("From");
    const to = screen.getByLabelText("To");

    for (const control of [title, airline, flightNo, from, to]) {
      expect(control).toHaveAttribute("required");
      expect(control).toHaveAttribute("aria-required", "true");
    }

    await user.click(screen.getByRole("button", { name: "Save booking" }));

    expect(screen.getByRole("alert")).toHaveTextContent("A title is required.");
    expect(title).toHaveFocus();
    for (const control of [title, airline, flightNo, from, to]) {
      expect(control).toHaveAttribute("aria-invalid", "true");
      expect(control.getAttribute("aria-describedby")).toBeTruthy();
    }
    expect(title).toHaveAccessibleDescription("A title is required.");
  });

  it("BookingDialog links masked confirmation and custom reminder hints via aria-describedby", () => {
    const api = makeOwnerApi();
    const { container } = render(
      <BookingDialog
        trip={TRIP}
        booking={BOOKING}
        people={[PERSON]}
        api={api}
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    assertValidLabels(container);
    expect(screen.getByLabelText("Confirmation #")).toHaveAccessibleDescription(
      "Leave blank to keep •••123.",
    );
    expect(screen.getByLabelText("Minutes before it starts")).toHaveAccessibleDescription(
      /0 means right when it starts/i,
    );
  });

  it("TripForm wires required, per-field error, focus, photo hint, and FieldGroup for travelers", async () => {
    const user = userEvent.setup();
    const api = makeOwnerApi();
    const { container } = render(
      <TripForm people={[PERSON]} api={api} onSaved={vi.fn()} onClose={vi.fn()} />,
    );

    assertValidLabels(container);
    expect(screen.getByRole("group", { name: "Who's coming" }).tagName).toBe("FIELDSET");
    expect(screen.getByLabelText("Upload cover photo")).toHaveAccessibleDescription(
      "JPEG, PNG, WebP, GIF, or AVIF · up to 10 MB",
    );

    const title = screen.getByLabelText("Title");
    expect(title).toHaveAttribute("required");
    expect(title).toHaveAttribute("aria-required", "true");

    await user.click(screen.getByRole("button", { name: "Save trip" }));
    expect(screen.getByRole("alert")).toHaveTextContent("A title is required.");
    expect(title).toHaveAttribute("aria-invalid", "true");
    expect(title).toHaveAccessibleDescription("A title is required.");
    expect(title).toHaveFocus();
  });

  it("CardForm wires required, per-field errors, aria-describedby, and focus management", async () => {
    const user = userEvent.setup();
    const api = makeOwnerApi();
    const { container } = render(<CardForm api={api} onSaved={vi.fn()} onClose={vi.fn()} />);

    assertValidLabels(container);
    const name = screen.getByLabelText("Card name");
    const balance = screen.getByLabelText("Points balance");
    const phone = screen.getByLabelText("Benefits hotline");

    expect(name).toHaveAttribute("required");
    expect(name).toHaveAttribute("aria-required", "true");

    await user.type(balance, "not-a-number");
    await user.type(phone, "abc");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(screen.getByRole("alert")).toHaveTextContent("A card name is required.");
    expect(name).toHaveFocus();
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(name).toHaveAccessibleDescription("A card name is required.");
    expect(balance).toHaveAttribute("aria-invalid", "true");
    expect(balance).toHaveAccessibleDescription("Points balance must be a whole number.");
    expect(phone).toHaveAttribute("aria-invalid", "true");
    expect(phone).toHaveAccessibleDescription("Benefits phone must be a phone number.");
  });

  it("PersonDetailFields sets autoComplete tokens and PersonForm/Me focus invalid Name", async () => {
    const user = userEvent.setup();
    render(<PersonDetailFieldsHarness />);
    expect(screen.getByLabelText("Name")).toHaveAttribute("autocomplete", "name");
    expect(screen.getByLabelText("Date of birth")).toHaveAttribute("autocomplete", "bday");
    expect(screen.getByLabelText("Email")).toHaveAttribute("autocomplete", "email");
    expect(screen.getByLabelText("Phone")).toHaveAttribute("autocomplete", "tel");

    const api = makeOwnerApi();
    render(<PersonForm api={api} onSaved={vi.fn()} onClose={vi.fn()} />);
    const pfName = screen.getAllByLabelText("Name")[1]!;
    expect(pfName).toHaveAttribute("required");
    expect(pfName).toHaveAttribute("aria-required", "true");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(pfName).toHaveAttribute("aria-invalid", "true");
    expect(pfName).toHaveAccessibleDescription("A name is required.");
    expect(pfName).toHaveFocus();
  });

  it("Me focuses invalid Name and exposes aria-invalid and aria-describedby", async () => {
    const user = userEvent.setup();
    const api = makeOwnerApi();
    render(
      <IdentityProvider api={api}>
        <Me api={api} />
      </IdentityProvider>,
    );

    const name = await screen.findByLabelText("Name");
    await user.clear(name);
    await user.click(screen.getByRole("button", { name: /save your profile/i }));

    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(name).toHaveAccessibleDescription("A name is required.");
    expect(name).toHaveFocus();
  });

  it("TripAccessDialog keeps Copy buttons outside labels and links invite expiry hint", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const api = makeOwnerApi();
    const { container } = render(
      <IdentityProvider api={api}>
        <TripAccessDialog trip={TRIP} api={api} onClose={vi.fn()} />
      </IdentityProvider>,
    );

    await screen.findByText(/only household owners have access/i);
    assertValidLabels(container);

    // Clicking the Trip link label focuses the input without triggering Copy.
    await user.click(screen.getByText("Trip link"));
    expect(screen.getByLabelText("Trip link")).toHaveFocus();
    expect(writeText).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: /create invite link/i }));
    const inviteInput = await screen.findByLabelText("Household invite link");
    assertValidLabels(container);
    expect(inviteInput).toHaveAccessibleDescription(
      "Shown once. Only an owner of the receiving household can accept it.",
    );
  });

  it("Settings links all .field-hint paragraphs and renders Anthropic key label only when input exists", async () => {
    const user = userEvent.setup();
    const api = makeOwnerApi();
    const { container } = render(
      <IdentityProvider api={api}>
        <Settings api={api} />
      </IdentityProvider>,
    );

    await screen.findByLabelText("Forward address");
    assertValidLabels(container);
    assertAllFieldHintsLinked(container);

    // Configured key in "unchanged" mode: no <label htmlFor="st-anthropic-key">
    expect(container.querySelector('label[for="st-anthropic-key"]')).toBeNull();

    // Switch to "remove" mode: still no <label htmlFor="st-anthropic-key">
    await user.click(screen.getByRole("button", { name: /remove/i }));
    expect(container.querySelector('label[for="st-anthropic-key"]')).toBeNull();
    assertValidLabels(container);

    // Switch back to unchanged, then Replace: password input mounted with valid label
    await user.click(screen.getByRole("button", { name: /keep configured key/i }));
    await user.click(screen.getByRole("button", { name: /^replace$/i }));
    const keyInput = screen.getByLabelText("Anthropic API key");
    expect(keyInput).toHaveAttribute("type", "password");
    assertValidLabels(container);

    // Invalid max tokens sets aria-invalid, inline error, and moves focus
    const maxTokens = screen.getByLabelText("Maximum output tokens");
    await user.clear(maxTokens);
    await user.type(maxTokens, "10");
    await user.click(screen.getByRole("button", { name: /save settings/i }));
    expect(maxTokens).toHaveAttribute("aria-invalid", "true");
    expect(maxTokens).toHaveFocus();
  });

  it("NotificationsCard links all .field-hint paragraphs and wires per-field errors + focus", async () => {
    const user = userEvent.setup();
    const api = makeOwnerApi();
    const { container } = render(
      <IdentityProvider api={api}>
        <NotificationsCard api={api} />
      </IdentityProvider>,
    );

    await screen.findByLabelText("Reminder lead time (minutes)");
    assertValidLabels(container);
    assertAllFieldHintsLinked(container);

    const lead = screen.getByLabelText("Reminder lead time (minutes)");
    await user.clear(lead);
    await user.type(lead, "-5");
    await user.click(screen.getByRole("button", { name: /save notification settings/i }));
    expect(lead).toHaveAttribute("aria-invalid", "true");
    expect(lead).toHaveFocus();

    const tz = screen.getByLabelText("Timezone");
    await user.clear(tz);
    await user.click(screen.getByRole("button", { name: /pin this timezone/i }));
    expect(tz).toHaveAttribute("aria-invalid", "true");
    expect(tz).toHaveFocus();
  });

  it("HouseholdAdmin, HouseholdMembers, and InstanceInvitesCard link all .field-hint paragraphs", async () => {
    const api = makeOwnerApi();
    const { container } = render(
      <IdentityProvider api={api}>
        <HouseholdAdmin api={api} />
        <HouseholdMembers api={api} />
        <InstanceInvitesCard api={api} />
      </IdentityProvider>,
    );

    await waitFor(() =>
      expect(screen.getByLabelText("Household name to confirm")).toBeInTheDocument(),
    );
    assertValidLabels(container);
    assertAllFieldHintsLinked(container);
  });
});
