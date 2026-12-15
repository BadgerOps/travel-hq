import { describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "../../../src/client/api/client.js";
import { IdentityProvider } from "../../../src/client/api/identity.js";
import { InboundEmailDetailDialog } from "../../../src/client/components/InboundEmailDetailDialog.js";
import type {
  HouseholdSettings,
  Identity,
  InboundEmailDetail,
  InboundEmailMetadata,
} from "../../../src/client/api/types.js";

const metadata: InboundEmailMetadata = {
  id: "ie-1",
  from: "sid@example.com",
  to: "trips@example.com",
  subject: "Fwd: Your Silverwood RV Park Reservation",
  status: "extracted",
  error: null,
  receivedAt: "2026-07-27T14:37:17.000Z",
};

/** The retention fields every detail response carries; overridden per test. */
const RETAINED = {
  rawState: "retained",
  rawExpiresAt: "2026-08-03T14:37:17.000Z",
  rawUnavailableReason: null,
} satisfies Pick<InboundEmailDetail, "rawState" | "rawExpiresAt" | "rawUnavailableReason">;

function apiWith(detail: InboundEmailDetail) {
  return { inboundEmails: { get: vi.fn(async () => detail) } };
}

describe("InboundEmailDetailDialog", () => {
  it("shows the extracted drafts, their raw data, and the message text", async () => {
    const api = apiWith({
      ...metadata,
      ...RETAINED,
      textBody: "Site A12, arriving July 30.",
      calendars: ["BEGIN:VCALENDAR\nEND:VCALENDAR"],
      drafts: [
        {
          id: "draft-1",
          inboundEmailId: "ie-1",
          ordinal: 0,
          kind: "lodging",
          title: "Silverwood RV Park",
          location: "Athol, ID",
          startsAt: "2026-07-30T22:00:00.000Z",
          startsAtTz: "America/Boise",
          endsAt: null,
          endsAtTz: null,
          confirmationNumber: "RV-4001",
          source: "ai",
          extracted: {
            costCents: 12_500,
            extractionProvider: "workers-ai",
            details: { site: "1", type: "RV", waterParkOpen: true },
          },
          status: "pending",
          bookingId: null,
          createdAt: "2026-07-27T14:37:20.000Z",
          resolvedAt: null,
        },
      ],
    });
    render(<InboundEmailDetailDialog email={metadata} api={api as never} onClose={vi.fn()} />);

    expect(await screen.findByText("Silverwood RV Park")).toBeInTheDocument();
    expect(api.inboundEmails.get).toHaveBeenCalledWith("ie-1");
    expect(screen.getByText("Athol, ID")).toBeInTheDocument();
    expect(screen.getByText("Confirmation RV-4001")).toBeInTheDocument();
    // Extracted values render as readable rows, never as JSON.
    expect(screen.getByText("Cost $125.00")).toBeInTheDocument();
    expect(screen.getByText("Site")).toBeInTheDocument();
    expect(screen.getByText("Water park open")).toBeInTheDocument();
    expect(screen.getByText("Yes")).toBeInTheDocument();
    expect(screen.getByText("Extracted by workers-ai")).toBeInTheDocument();
    expect(screen.queryByText(/costCents/)).not.toBeInTheDocument();
    expect(screen.getByText("Site A12, arriving July 30.")).toBeInTheDocument();
    expect(screen.getByText(/Calendar attachment/)).toBeInTheDocument();
  });

  it("explains a rejected email instead of showing an empty draft list", async () => {
    const rejected: InboundEmailMetadata = {
      ...metadata,
      id: "ie-2",
      status: "rejected",
      error: "sender is not on the household allowlist",
    };
    const api = apiWith({
      ...rejected,
      textBody: null,
      calendars: [],
      drafts: [],
      rawState: "never-stored",
      rawExpiresAt: null,
      rawUnavailableReason: "No copy of the forwarded message was stored for this email.",
    });
    render(<InboundEmailDetailDialog email={rejected} api={api as never} onClose={vi.fn()} />);

    expect(await screen.findByText(/rejected before extraction/i)).toBeInTheDocument();
    expect(screen.getByText("sender is not on the household allowlist")).toBeInTheDocument();
    expect(screen.getByText(/no copy of the forwarded message was stored/i)).toBeInTheDocument();
  });

  it("states when a retained message is due to be deleted", async () => {
    const api = apiWith({
      ...metadata,
      ...RETAINED,
      textBody: "Site A12, arriving July 30.",
      calendars: [],
      drafts: [],
    });
    render(<InboundEmailDetailDialog email={metadata} api={api as never} onClose={vi.fn()} />);
    expect(await screen.findByText(/kept until/i)).toHaveTextContent(/then deleted automatically/i);
  });

  it("explains a purged message instead of implying none was ever stored", async () => {
    // The distinction the API draws, carried through to the reader: this
    // message existed and aged out, which is very different from "we never
    // kept it" and from "we cannot decrypt it".
    const api = apiWith({
      ...metadata,
      textBody: null,
      calendars: [],
      drafts: [],
      rawState: "purged",
      rawExpiresAt: null,
      rawUnavailableReason:
        "The forwarded message is no longer retained — its retention window has passed, so only the extracted bookings and this summary remain.",
    });
    render(<InboundEmailDetailDialog email={metadata} api={api as never} onClose={vi.fn()} />);
    expect(await screen.findByText(/no longer retained/i)).toBeInTheDocument();
    expect(screen.getByText(/only the message text is affected/i)).toBeInTheDocument();
    expect(screen.queryByText(/kept until/i)).not.toBeInTheDocument();
  });

  it("reports a failed detail load", async () => {
    const api = {
      inboundEmails: {
        get: vi.fn(async () => {
          throw new ApiError("/api/inbound-emails/ie-1 failed: detail unavailable", 500);
        }),
      },
    };
    render(<InboundEmailDetailDialog email={metadata} api={api as never} onClose={vi.fn()} />);
    // errorMessage() deliberately never interpolates server text.
    expect(await screen.findByRole("alert")).toHaveTextContent(/something went wrong/i);
  });

  it("offers Retry extraction for a retained failed email and refreshes on success", async () => {
    const failedMeta: InboundEmailMetadata = {
      ...metadata,
      id: "ie-failed",
      status: "failed",
      error: "Extraction failed: The model found no bookings in this email",
    };
    const get = vi
      .fn<() => Promise<InboundEmailDetail>>()
      .mockResolvedValueOnce({
        ...failedMeta,
        ...RETAINED,
        textBody: "Hotel confirmation #TEST000123",
        calendars: [],
        drafts: [],
      })
      .mockResolvedValueOnce({
        ...failedMeta,
        status: "extracted",
        error: null,
        ...RETAINED,
        textBody: "Hotel confirmation #TEST000123",
        calendars: [],
        drafts: [
          {
            id: "draft-99",
            inboundEmailId: "ie-failed",
            ordinal: 0,
            kind: "lodging",
            title: "Example Garden Inn",
            location: "Boise, ID",
            startsAt: "2030-06-01T22:00:00.000Z",
            startsAtTz: "America/Boise",
            endsAt: null,
            endsAtTz: null,
            confirmationNumber: "TEST000123",
            source: "ai",
            extracted: { extractionProvider: "workers-ai" },
            status: "pending",
            bookingId: null,
            createdAt: "2026-12-06T20:00:00.000Z",
            resolvedAt: null,
          },
        ],
      });
    const reextract = vi.fn(async () => ({
      inboundEmailId: "ie-failed",
      status: "extracted" as const,
      error: null,
      bookings: [{ kind: "lodging" as const, title: "Example Garden Inn" }],
    }));
    const onReextracted = vi.fn();
    const api = { inboundEmails: { get }, imports: { reextract } };

    render(
      <InboundEmailDetailDialog
        email={failedMeta}
        api={api as never}
        onClose={vi.fn()}
        onReextracted={onReextracted}
      />,
    );

    const retryBtn = await screen.findByRole("button", { name: /retry extraction/i });
    await userEvent.click(retryBtn);

    expect(reextract).toHaveBeenCalledWith("ie-failed");
    expect(await screen.findByText("Example Garden Inn")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(/extracted 1 booking/i);
    expect(onReextracted).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: /retry extraction/i })).not.toBeInTheDocument();
  });

  it("hides Retry extraction once a failed email's raw body has been purged", async () => {
    const failedMeta: InboundEmailMetadata = {
      ...metadata,
      id: "ie-purged",
      status: "failed",
      error: "Extraction failed",
    };
    const api = {
      inboundEmails: {
        get: vi.fn(async () => ({
          ...failedMeta,
          textBody: null,
          calendars: [],
          drafts: [],
          rawState: "purged" as const,
          rawExpiresAt: null,
          rawUnavailableReason: "The forwarded message is no longer retained.",
        })),
      },
      imports: { reextract: vi.fn() },
    };
    render(<InboundEmailDetailDialog email={failedMeta} api={api as never} onClose={vi.fn()} />);
    expect(await screen.findByText(/no longer retained/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /retry extraction/i })).not.toBeInTheDocument();
  });

  it("styles rejected status with tag-warn, explains security body discard, and allows one-click allowlisting", async () => {
    const rejected: InboundEmailMetadata = {
      ...metadata,
      id: "ie-rej-allow",
      from: "Traveler@Example.COM",
      status: "rejected",
      error: "sender is not on the household allowlist",
    };
    const settingsBase: HouseholdSettings = {
      forwardAddress: "trips@example.com",
      senderAllowlist: ["existing@example.com"],
      aiModel: "@cf/meta/llama-3.1-8b-instruct",
      aiMaxTokens: 4096,
      aiProvider: "workers-ai",
      anthropicModel: "claude-sonnet-4-5",
      anthropicKeyConfigured: false,
      extractionInstructions: "",
    };
    const settingsGet = vi.fn(async () => ({
      ...settingsBase,
      senderAllowlist: [...settingsBase.senderAllowlist],
    }));
    const settingsUpdate = vi.fn(async (input: { senderAllowlist?: string[] }) => ({
      ...settingsBase,
      senderAllowlist: input.senderAllowlist ?? settingsBase.senderAllowlist,
    }));
    const onAllowlistUpdated = vi.fn();
    const api = {
      inboundEmails: {
        get: vi.fn(async () => ({
          ...rejected,
          textBody: null,
          calendars: [],
          drafts: [],
          rawState: "never-stored" as const,
          rawExpiresAt: null,
          rawUnavailableReason: "No copy of the forwarded message was stored for this email.",
        })),
      },
      settings: { get: settingsGet, update: settingsUpdate },
    };

    const renderAsRole = (role: Identity["role"], ui: ReactNode) =>
      render(
        <IdentityProvider
          api={
            {
              me: async () => ({
                userId: "u1",
                email: "owner@example.com",
                householdId: "hh-1",
                role,
              }),
            } as never
          }
        >
          {ui}
        </IdentityProvider>,
      );

    renderAsRole(
      "owner",
      <InboundEmailDetailDialog
        email={rejected}
        api={api as never}
        onAllowlistUpdated={onAllowlistUpdated}
        onClose={vi.fn()}
      />,
    );

    const statusTag = await screen.findByText("rejected");
    expect(statusTag).toHaveClass("tag-warn");
    expect(screen.getByText(/discards rejected email bodies for security/i)).toBeInTheDocument();
    expect(
      screen.getByText(/traveler@example\.com is not on your household allowlist/i),
    ).toBeInTheDocument();

    const allowBtn = await screen.findByRole("button", { name: /allow sender/i });
    await userEvent.click(allowBtn);

    expect(settingsUpdate).toHaveBeenCalledWith({
      senderAllowlist: ["existing@example.com", "traveler@example.com"],
    });
    expect(onAllowlistUpdated).toHaveBeenCalledWith([
      "existing@example.com",
      "traveler@example.com",
    ]);
    expect(
      await screen.findByText(/allowed traveler@example\.com\. re-forward/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /allow sender/i })).not.toBeInTheDocument();
  });

  it("omits Allow sender for DMARC/DKIM-only rejections, already-allowed senders, and viewers", async () => {
    const dmarcRejected: InboundEmailMetadata = {
      ...metadata,
      id: "ie-dmarc",
      from: "traveler@example.com",
      status: "rejected",
      error: "sender did not pass DMARC/SPF authentication",
    };
    const api = {
      inboundEmails: {
        get: vi.fn(async () => ({
          ...dmarcRejected,
          textBody: null,
          calendars: [],
          drafts: [],
          rawState: "never-stored" as const,
          rawExpiresAt: null,
          rawUnavailableReason: "No copy of the forwarded message was stored for this email.",
        })),
      },
      settings: {
        get: vi.fn(async () => ({
          forwardAddress: "trips@example.com",
          senderAllowlist: ["traveler@example.com"],
          aiModel: "@cf/meta/llama-3.1-8b-instruct",
          aiMaxTokens: 4096,
          aiProvider: "workers-ai" as const,
          anthropicModel: "claude-sonnet-4-5",
          anthropicKeyConfigured: false,
          extractionInstructions: "",
        })),
        update: vi.fn(),
      },
    };

    const { unmount } = render(
      <InboundEmailDetailDialog
        email={dmarcRejected}
        api={api as never}
        senderAllowlist={["traveler@example.com"]}
        onClose={vi.fn()}
      />,
    );
    expect(
      await screen.findByText(/failed DMARC or SPF email authentication/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /allow sender/i })).not.toBeInTheDocument();
    unmount();

    // Viewer cannot see Allow sender even on an unallowlisted rejection.
    const unallowlisted: InboundEmailMetadata = {
      ...metadata,
      id: "ie-viewer",
      from: "unlisted@example.com",
      status: "rejected",
      error: "sender is not on the household allowlist",
    };
    render(
      <IdentityProvider
        api={
          {
            me: async () => ({
              userId: "u2",
              email: "viewer@example.com",
              householdId: "hh-1",
              role: "viewer" as const,
            }),
          } as never
        }
      >
        <InboundEmailDetailDialog
          email={unallowlisted}
          api={api as never}
          senderAllowlist={[]}
          onClose={vi.fn()}
        />
      </IdentityProvider>,
    );
    expect(
      await screen.findByText(/unlisted@example\.com is not on your household/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /allow sender/i })).not.toBeInTheDocument();
  });
});
