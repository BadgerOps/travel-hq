import { describe, it, expect, vi } from "vitest";
import type { ReactNode } from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Settings } from "../../../src/client/pages/Settings.js";
import { ApiError } from "../../../src/client/api/client.js";
import { IdentityProvider } from "../../../src/client/api/identity.js";
import type {
  AuditEntry,
  Identity,
  InboundEmailDetail,
  InboundEmailMetadata,
} from "../../../src/client/api/types.js";
import {
  RAW_RETENTION_EXTRACTED_DAYS,
  RAW_RETENTION_UNRESOLVED_DAYS,
} from "../../../src/shared/email-retention.js";
import pkg from "../../../package.json" with { type: "json" };

const SETTINGS = {
  forwardAddress: "trips@example.foo",
  senderAllowlist: ["badger@example.com", "airline.com"],
  aiModel: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  aiMaxTokens: 4_096,
  aiProvider: "workers-ai" as const,
  anthropicModel: "claude-opus-4-8",
  anthropicKeyConfigured: false,
  extractionInstructions: "",
};

function makeApi(over: Record<string, unknown> = {}) {
  return {
    settings: {
      get: vi.fn(async () => SETTINGS),
      update: vi.fn(async (input: Record<string, unknown>) => ({ ...SETTINGS, ...input })),
      testExtraction: vi.fn(async () => ({ bookings: [] })),
      // Empty catalog: the component keeps its built-in presets, so the
      // existing tests see the same options they always did.
      aiModels: vi.fn(async () => ({ models: [] })),
      ...over,
    },
    inboundEmails: {
      list: vi.fn(async (): Promise<InboundEmailMetadata[]> => []),
      get: vi.fn(async (): Promise<InboundEmailDetail> => {
        throw new Error("inboundEmails.get not mocked");
      }),
    },
    audit: {
      reveals: vi.fn(async (): Promise<AuditEntry[]> => []),
    },
    // The members section reads the roster as soon as it mounts. Nothing in
    // this file asserts against it — HouseholdMembers has its own suite — but
    // an unmocked group here would be a TypeError inside a child's effect,
    // which surfaces as an unrelated settings test failing for no visible
    // reason.
    household: {
      members: vi.fn(async () => []),
      invite: vi.fn(),
      setRole: vi.fn(),
      // Owner-only household card (#92); asserted in its own suite.
      current: vi.fn(async () => ({ id: "hh-a", name: "Badgers" })),
      rename: vi.fn(),
      remove: vi.fn(),
    },
  };
}

function asRole(role: Identity["role"], ui: ReactNode) {
  const me = async () => ({
    userId: "u1",
    email: "badger@example.com",
    householdId: "hh-a",
    role,
  });
  return render(<IdentityProvider api={{ me } as never}>{ui}</IdentityProvider>);
}

function renderSettings(api = makeApi(), role: Identity["role"] = "owner") {
  asRole(role, <Settings api={api as never} />);
  return api;
}

describe("Settings", () => {
  it("explains how to recover when an extraction test exhausts quota", async () => {
    renderSettings(
      makeApi({
        testExtraction: vi.fn(async () => {
          throw new ApiError("quota", 429);
        }),
      }),
    );
    await userEvent.type(await screen.findByLabelText("Email body"), "A booking");
    await userEvent.click(screen.getByRole("button", { name: /run test/i }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/quota is exhausted/i);
    expect(alert).toHaveTextContent(/reset.*Anthropic API key/i);
    expect(alert).not.toHaveTextContent(/went wrong reaching/i);
  });

  it("states how long forwarded mail is kept, using the enforced constants", async () => {
    // The point is not the wording but that the numbers on screen are the
    // same ones the purge uses — a hard-coded "30 days" in JSX is how a
    // privacy promise drifts away from the behaviour behind it.
    renderSettings();
    const policy = await screen.findByText(/kept in this household|forwarded mail is stored/i);
    const section = policy.closest(".settings-retention");
    expect(section).not.toBeNull();
    expect(section).toHaveTextContent(`${RAW_RETENTION_EXTRACTED_DAYS} days`);
    expect(section).toHaveTextContent(`${RAW_RETENTION_UNRESOLVED_DAYS} days`);
    expect(section).toHaveTextContent(/stored encrypted/i);
    expect(section).toHaveTextContent(/bookings extracted from it are kept/i);
  });

  it("populates the Workers AI model presets from the catalog endpoint", async () => {
    const api = makeApi({
      aiModels: vi.fn(async () => ({
        models: [
          {
            name: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
            description: "Meta's 70B instruct",
          },
          { name: "@cf/openai/gpt-oss-20b", description: "OpenAI GPT-OSS 20B" },
        ],
      })),
    });
    renderSettings(api);
    const select = await screen.findByLabelText("Extraction model");
    expect(
      await within(select).findByRole("option", { name: "@cf/openai/gpt-oss-20b" }),
    ).toBeInTheDocument();
    expect(within(select).getAllByRole("option")).toHaveLength(2);
    expect(screen.queryByText(/custom model id/i)).not.toBeInTheDocument();
    expect(api.settings.aiModels).toHaveBeenCalledTimes(1);
  });

  it("keeps the built-in presets when the catalog pull fails", async () => {
    const api = makeApi({
      aiModels: vi.fn(async () => {
        throw new Error("catalog down");
      }),
    });
    renderSettings(api);
    const select = await screen.findByLabelText("Extraction model");
    expect(
      within(select).getByRole("option", {
        name: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      }),
    ).toBeInTheDocument();
    expect(
      within(select).getByRole("option", { name: "@cf/meta/llama-3.3-70b-instruct-fp8-fast" }),
    ).toBeInTheDocument();
  });

  it("renders the three agent-configuration fields from the server", async () => {
    renderSettings();
    expect(await screen.findByLabelText("Forward address")).toHaveValue("trips@example.foo");
    expect(screen.getByLabelText("Sender allowlist")).toHaveValue(
      "badger@example.com\nairline.com",
    );
    expect(screen.getByLabelText("Extraction model")).toHaveValue(
      "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    );
    expect(screen.getByLabelText("Maximum output tokens")).toHaveValue(4_096);
    expect(screen.getByText(/exact addresses can use verified DKIM/i)).toBeInTheDocument();
    expect(screen.getByText(/domain entries require Cloudflare verification/i)).toBeInTheDocument();
  });

  it("shows the model default when the household has no row yet", async () => {
    const api = makeApi({
      get: vi.fn(async () => ({
        forwardAddress: null,
        senderAllowlist: [],
        aiModel: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      })),
    });
    renderSettings(api);
    expect(await screen.findByLabelText("Extraction model")).toHaveValue(
      "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    );
    expect(screen.getByLabelText("Forward address")).toHaveValue("");
  });

  it("saves the edited fields, splitting the allowlist on lines", async () => {
    const api = renderSettings();
    const allowlist = await screen.findByLabelText("Sender allowlist");
    await userEvent.clear(allowlist);
    await userEvent.type(allowlist, "one@example.com{enter}hotels.com");
    await userEvent.click(screen.getByRole("button", { name: /save settings/i }));
    expect(await screen.findByText(/settings saved/i)).toBeInTheDocument();
    expect(api.settings.update).toHaveBeenCalledWith(
      expect.objectContaining({
        forwardAddress: "trips@example.foo",
        senderAllowlist: ["one@example.com", "hotels.com"],
        aiModel: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      }),
    );
  });

  it("saves an in-app household model change", async () => {
    const api = renderSettings();
    const model = await screen.findByLabelText("Extraction model");
    await userEvent.selectOptions(model, "@cf/openai/gpt-oss-20b");
    await userEvent.click(screen.getByRole("button", { name: /save settings/i }));

    expect(await screen.findByText(/settings saved/i)).toBeInTheDocument();
    expect(api.settings.update).toHaveBeenCalledWith(
      expect.objectContaining({ aiModel: "@cf/openai/gpt-oss-20b" }),
    );
    expect(screen.getByText(/only current extraction-compatible models/i)).toBeInTheDocument();
  });

  it("saves and validates the Workers AI output-token budget", async () => {
    const api = renderSettings();
    const tokens = await screen.findByLabelText("Maximum output tokens");
    await userEvent.clear(tokens);
    await userEvent.type(tokens, "6144");
    await userEvent.click(screen.getByRole("button", { name: /save settings/i }));
    expect(api.settings.update).toHaveBeenCalledWith(
      expect.objectContaining({ aiMaxTokens: 6_144 }),
    );

    await userEvent.clear(tokens);
    await userEvent.type(tokens, "9000");
    await userEvent.click(screen.getByRole("button", { name: /save settings/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/256 to 8192/);
  });

  it("shows usage and lets only the owner regenerate a read-only address", async () => {
    const regenerateForwardAddress = vi.fn(async () => ({
      ...SETTINGS,
      forwardAddress: "h-new@ingest.example.com",
    }));
    renderSettings(
      makeApi({
        aiUsage: vi.fn(async () => ({ monthly: 12, monthlyLimit: 200, daily: 2, dailyLimit: 20 })),
        regenerateForwardAddress,
      }),
    );
    expect(await screen.findByText(/12 \/ 200 extractions this month/)).toBeInTheDocument();
    expect(await screen.findByLabelText("Forward address")).toHaveAttribute("readonly");
    await userEvent.click(
      await screen.findByRole("button", { name: /regenerate forward address/i }),
    );
    expect(await screen.findByDisplayValue("h-new@ingest.example.com")).toBeInTheDocument();
    expect(regenerateForwardAddress).toHaveBeenCalledOnce();
  });

  it("does not offer address regeneration to admins", async () => {
    renderSettings(makeApi(), "admin");
    await screen.findByLabelText("Forward address");
    expect(
      screen.queryByRole("button", { name: /regenerate forward address/i }),
    ).not.toBeInTheDocument();
  });

  it("shows the owners-and-admins card to a viewer (server 403), not the form", async () => {
    const api = makeApi({
      get: vi.fn(async () => {
        throw new ApiError("/api/settings failed: Forbidden", 403);
      }),
    });
    renderSettings(api, "viewer");
    expect(await screen.findByText(/owners and admins only/i)).toBeInTheDocument();
    expect(screen.queryByLabelText("Forward address")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /save settings/i })).not.toBeInTheDocument();
  });

  it("reports a failed load rather than looking unconfigured", async () => {
    const api = makeApi({
      get: vi.fn(async () => {
        throw new ApiError("/api/settings failed: boom", 500);
      }),
    });
    renderSettings(api);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText(/Loading/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Forward address")).not.toBeInTheDocument();
  });

  it("keeps the operator's input when a save is rejected", async () => {
    const api = makeApi({
      update: vi.fn(async () => {
        throw new ApiError("/api/settings failed: Invalid settings", 400);
      }),
    });
    renderSettings(api);
    const model = await screen.findByLabelText("Extraction model");
    await userEvent.selectOptions(model, "@cf/openai/gpt-oss-20b");
    await userEvent.click(screen.getByRole("button", { name: /save settings/i }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(model).toHaveValue("@cf/openai/gpt-oss-20b");
  });

  it("renders the ingest-activity placeholder with an honest empty state", async () => {
    renderSettings();
    await screen.findByLabelText("Forward address");
    const section = screen.getByRole("region", { name: /recent ingest activity/i });
    expect(section).toBeInTheDocument();
    expect(screen.getByText(/nothing ingested yet/i)).toBeInTheDocument();
  });

  /**
   * The build string only earns its place if it is the real one. Comparing
   * against package.json (rather than a literal, or against __APP_VERSION__
   * itself — which would pass even if the define were echoing nothing) is what
   * makes this catch the likely failure: the constant is injected by a `define`
   * that the client config has to repeat, and a missing one renders
   * "vundefined" while every other test still passes.
   */
  it("shows the running version so a bug report can name its build", async () => {
    renderSettings();
    const about = await screen.findByRole("region", { name: /about this build/i });
    expect(within(about).getByText(`v${pkg.version}`)).toBeInTheDocument();
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(about).toHaveTextContent(/quote this version/i);
  });

  it("still shows the version to a viewer who cannot read the settings", async () => {
    // A viewer sees only the "owners and admins only" card, and is exactly the
    // person most likely to be reporting a problem to someone else.
    const api = makeApi({
      get: vi.fn(async () => {
        throw new ApiError("/api/settings failed: Forbidden", 403);
      }),
    });
    renderSettings(api, "viewer");
    const about = await screen.findByRole("region", { name: /about this build/i });
    expect(within(about).getByText(`v${pkg.version}`)).toBeInTheDocument();
  });

  it("configures Anthropic with a write-only key and instruction counter", async () => {
    const api = renderSettings();
    await screen.findByLabelText("AI provider");
    await userEvent.selectOptions(screen.getByLabelText("AI provider"), "anthropic");
    expect(screen.getByLabelText("Anthropic model")).toHaveValue("claude-opus-4-8");
    await userEvent.type(screen.getByLabelText("Anthropic API key"), "sk-ant-new");
    await userEvent.type(screen.getByLabelText("Household extraction instructions"), "Prefer BOI.");
    expect(screen.getByText(/11\/2000/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /save settings/i }));
    expect(api.settings.update).toHaveBeenCalledWith(
      expect.objectContaining({
        aiProvider: "anthropic",
        anthropicApiKey: "sk-ant-new",
        extractionInstructions: "Prefer BOI.",
      }),
    );
  });

  it("shows configured key controls without rendering a key value even on Workers AI", async () => {
    const api = makeApi({
      get: vi.fn(async () => ({
        ...SETTINGS,
        anthropicKeyConfigured: true,
      })),
    });
    renderSettings(api);
    expect(await screen.findByText(/configured ••••/i)).toBeInTheDocument();
    expect(screen.queryByDisplayValue(/sk-ant/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /replace/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /remove/i })).toBeInTheDocument();
  });

  it("runs a dry extraction and renders draft-style results", async () => {
    const api = makeApi({
      testExtraction: vi.fn(async () => ({
        bookings: [
          {
            kind: "flight",
            title: "BOI to STS",
            location: "Boise",
            startsAt: null,
            startsAtTz: null,
            endsAt: null,
            endsAtTz: null,
            confirmationNumber: "FLY123",
            costCents: null,
            details: {},
          },
        ],
      })),
    });
    renderSettings(api);
    await screen.findByLabelText("Email body");
    await userEvent.type(screen.getByLabelText("Subject"), "Flight");
    await userEvent.type(screen.getByLabelText("Email body"), "Confirmation FLY123");
    await userEvent.click(screen.getByRole("button", { name: /run test/i }));
    expect(await screen.findByText("BOI to STS")).toBeInTheDocument();
    expect(api.settings.testExtraction).toHaveBeenCalledWith({
      subject: "Flight",
      text: "Confirmation FLY123",
    });
  });

  it("renders recent ingest failure metadata", async () => {
    const api = makeApi();
    api.inboundEmails.list.mockResolvedValue([
      {
        id: "ie-fail",
        from: "airline@example.com",
        to: "trips@example.com",
        subject: "Broken extraction",
        status: "failed",
        error: "Extraction failed: rate limited",
        receivedAt: "2026-07-23T12:00:00.000Z",
      },
    ]);
    renderSettings(api);
    expect(await screen.findByText("Broken extraction")).toBeInTheDocument();
    expect(screen.getByText("Extraction failed: rate limited")).toBeInTheDocument();
    expect(screen.getByText("failed")).toBeInTheDocument();
  });

  /**
   * Issue #8: the reveal audit trail is only worth persisting if an owner can
   * actually read it, so the surface is part of the feature, not a follow-up.
   */
  describe("reveal activity", () => {
    const ENTRY: AuditEntry = {
      id: "a1",
      event: "document_reveal",
      actorUserId: "u2",
      actorEmail: "ava@example.com",
      subjectType: "person",
      subjectId: "person-0191c3d4e5f6a7b8",
      field: "passport_number",
      tripId: null,
      // Somebody else's passport number, which is the case this panel exists
      // to surface; a self-reveal is the one it can afford to bury.
      selfService: false,
      fields: null,
      at: "2026-07-29T18:04:00.000Z",
    };

    it("shows who revealed what and when, and says the value is not stored", async () => {
      const api = makeApi();
      api.audit.reveals.mockResolvedValue([ENTRY]);
      renderSettings(api);

      const section = await screen.findByRole("region", { name: /reveal activity/i });
      expect(within(section).getByText(/passport number/i)).toBeInTheDocument();
      expect(within(section).getByText("ava@example.com")).toBeInTheDocument();
      expect(within(section).getByText(/never stored/i)).toBeInTheDocument();
    });

    it("renders an honest empty state rather than an empty box", async () => {
      renderSettings();
      const section = await screen.findByRole("region", { name: /reveal activity/i });
      expect(within(section).getByText(/no reveals yet/i)).toBeInTheDocument();
    });

    /**
     * The endpoint is owner-only and 403s for an admin. A panel that cannot be
     * populated should not be shown at all -- and, crucially, that failure must
     * not surface as an error over the settings form, which works fine.
     */
    it("hides itself when the endpoint denies the caller, without reporting an error", async () => {
      const api = makeApi();
      api.audit.reveals.mockRejectedValue(new ApiError("nope", 403));
      renderSettings(api, "admin");

      await screen.findByLabelText("Forward address");
      expect(screen.queryByRole("region", { name: /reveal activity/i })).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  it("opens the parsed-data dialog when an ingest activity entry is clicked", async () => {
    const api = makeApi();
    const metadata: InboundEmailMetadata = {
      id: "ie-1",
      from: "sid@example.com",
      to: "trips@example.com",
      subject: "Fwd: Your Silverwood RV Park Reservation",
      status: "extracted",
      error: null,
      receivedAt: "2026-07-27T14:37:17.000Z",
    };
    api.inboundEmails.list.mockResolvedValue([metadata]);
    api.inboundEmails.get.mockResolvedValue({
      ...metadata,
      rawState: "retained",
      rawExpiresAt: "2026-08-03T14:37:17.000Z",
      rawUnavailableReason: null,
      textBody: "Site A12, arriving July 30.",
      calendars: [],
      drafts: [
        {
          id: "draft-1",
          inboundEmailId: "ie-1",
          ordinal: 0,
          kind: "lodging",
          title: "Silverwood RV Park",
          location: "Athol, ID",
          startsAt: null,
          startsAtTz: null,
          endsAt: null,
          endsAtTz: null,
          confirmationNumber: "RV-4001",
          source: "ai",
          extracted: { costCents: 12_500 },
          status: "pending",
          bookingId: null,
          createdAt: "2026-07-27T14:37:20.000Z",
          resolvedAt: null,
        },
      ],
    });
    renderSettings(api);

    await userEvent.click(
      await screen.findByRole("button", {
        name: /^fwd: your silverwood.*, view parsed data$/i,
      }),
    );

    const dialog = await screen.findByRole("dialog");
    expect(api.inboundEmails.get).toHaveBeenCalledWith("ie-1");
    expect(await within(dialog).findByText("Silverwood RV Park")).toBeInTheDocument();
    expect(within(dialog).getByText("Confirmation RV-4001")).toBeInTheDocument();
    expect(within(dialog).getByText(/site a12, arriving july 30/i)).toBeInTheDocument();
  });
});

/**
 * Notification settings are no longer here. They are per-user, and this page
 * is where the HOUSEHOLD is administered — the card sat beside email-ingest
 * and extraction-model controls only an owner may touch while itself ignoring
 * `useCanWrite()`, which was the standing evidence it was in the wrong place.
 * Its behaviour is now asserted in tests/client/pages/Me.test.tsx.
 */
describe("Settings — what moved to /me", () => {
  it("no longer renders notification settings", async () => {
    renderSettings();
    // Waited for, not merely queried: an assertion that something is absent
    // passes trivially against a page that has not finished loading.
    await screen.findByLabelText(/forward address/i);
    expect(screen.queryByRole("region", { name: /notifications/i })).toBeNull();
    expect(screen.queryByLabelText(/reminder lead time/i)).toBeNull();
    expect(screen.queryByLabelText(/digest send time/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /enable notifications/i })).toBeNull();
  });

  /**
   * A household viewer is refused /api/settings, which is correct. There is
   * now genuinely nothing on this page for them, so the refusal has to point
   * at where their own settings went rather than stopping at "not for you".
   */
  it("points a refused viewer at their own profile instead of showing them a notifications card", async () => {
    const api = makeApi({
      get: vi.fn(async () => {
        throw new ApiError("/api/settings failed", 403);
      }),
    });
    renderSettings(api, "viewer");
    expect(await screen.findByText(/owners and admins only/i)).toBeInTheDocument();
    expect(screen.getByText(/your profile page/i)).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: /notifications/i })).toBeNull();
  });
});

/**
 * The members section takes the place `/people` used to hold. This file owns
 * only its PLACEMENT — the section itself is tested in the household suite.
 */
describe("Settings — members", () => {
  it("renders the members section above the email-ingest settings", async () => {
    renderSettings();
    const members = await screen.findByRole("region", { name: /household members/i });
    const ingest = await screen.findByLabelText(/forward address/i);
    // DOCUMENT_POSITION_FOLLOWING: the ingest form comes after the roster.
    expect(members.compareDocumentPosition(ingest) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("Settings — Nocturne cards (calendar feeds, AI quota)", () => {
  const feeds = () => ({
    list: vi.fn(async () => [
      {
        id: "f1",
        label: "Phone",
        person_id: null,
        include_confirmations: 0,
        revoked_at: null,
        created_at: "x",
      },
      {
        id: "f2",
        label: "Work",
        person_id: "p1",
        include_confirmations: 1,
        revoked_at: null,
        created_at: "x",
      },
    ]),
    create: vi.fn(),
    revoke: vi.fn(),
  });

  it("renders calendar feeds as a card inside the settings layout, with safe-content badges", async () => {
    const api = { ...makeApi(), calendarFeeds: feeds() };
    renderSettings(api as never);
    const heading = await screen.findByRole("heading", { name: "Calendar feeds (.ics)" });
    const card = heading.closest("section")!;
    expect(card).toHaveClass("card", "calendar-feeds");
    // Inside the main column, not dropped above the page layout.
    expect(card.closest(".split-main-rail .settings-main")).not.toBeNull();
    expect(within(card).getByText("Private .ics Calendar Feeds")).toHaveClass("card-kicker");
    expect(await within(card).findByText("No costs · No confirmations")).toHaveClass("tag-ok");
    expect(within(card).getByText("Includes confirmations")).toHaveClass("tag-warn");
    expect(within(card).getByRole("button", { name: "Revoke Phone" })).toHaveClass("btn-danger");
    expect(within(card).getByRole("button", { name: "Create feed" })).toHaveClass("btn-primary");
    expect(within(card).getByLabelText("Feed label")).toHaveClass("input");
  });

  it("still gives a viewer their feeds card in the forbidden branch", async () => {
    const api = {
      ...makeApi({
        get: vi.fn(async () => {
          throw new ApiError("/api/settings failed: Forbidden", 403);
        }),
      }),
      calendarFeeds: feeds(),
    };
    renderSettings(api as never, "viewer");
    expect(await screen.findByText(/owners and admins only/i)).toBeInTheDocument();
    const heading = screen.getByRole("heading", { name: "Calendar feeds (.ics)" });
    expect(heading.closest(".settings-main")).not.toBeNull();
  });

  it("shows Workers AI usage as monthly and daily meters", async () => {
    renderSettings(
      makeApi({
        aiUsage: vi.fn(async () => ({
          monthly: 150,
          monthlyLimit: 200,
          daily: 19,
          dailyLimit: 20,
        })),
      }),
    );
    const quota = await screen.findByRole("group", { name: "Workers AI quota" });
    const month = within(quota).getByRole("progressbar", { name: /this month/ });
    expect(month).toHaveAttribute("aria-valuenow", "150");
    expect(month).toHaveAttribute("aria-valuemax", "200");
    expect(month.firstElementChild).toHaveClass("meter-fill", "is-warn");
    expect(month.firstElementChild).toHaveStyle({ width: "75%" });
    const day = within(quota).getByRole("progressbar", { name: /today/ });
    expect(day.firstElementChild).toHaveClass("is-danger");
    expect(within(quota).getByText(/19 \/ 20 today/)).toBeInTheDocument();
    expect(within(quota).queryByText(/BYO Anthropic Key/)).not.toBeInTheDocument();
  });

  it("badges a saved BYO Anthropic key as uncapped", async () => {
    renderSettings(
      makeApi({
        get: vi.fn(async () => ({
          ...SETTINGS,
          aiProvider: "anthropic",
          anthropicKeyConfigured: true,
        })),
        aiUsage: vi.fn(async () => ({ monthly: 3, monthlyLimit: 200, daily: 1, dailyLimit: 20 })),
      }),
    );
    const quota = await screen.findByRole("group", { name: "Workers AI quota" });
    expect(await within(quota).findByText("BYO Anthropic Key · Uncapped")).toHaveClass("tag-ok");
    expect(
      within(quota).getByRole("progressbar", { name: /this month/ }).firstElementChild,
    ).toHaveClass("is-ok");
  });

  it("renders rejected ingest activity chips with tag-warn styling", async () => {
    const api = {
      ...makeApi(),
      inboundEmails: {
        list: vi.fn(async () => [
          {
            id: "ie-rej-settings",
            from: "unlisted@example.com",
            to: "trips@example.foo",
            subject: "Blocked confirmation",
            status: "rejected" as const,
            error: "sender is not on the household allowlist",
            receivedAt: "2026-12-12T12:00:00.000Z",
          },
        ]),
        get: vi.fn(),
      },
    };
    renderSettings(api);
    const chip = await screen.findByText("rejected");
    expect(chip).toHaveClass("tag-warn");
  });
});
