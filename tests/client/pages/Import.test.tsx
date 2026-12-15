import { describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Import } from "../../../src/client/pages/Import.js";
import { IdentityProvider } from "../../../src/client/api/identity.js";
import type { Identity } from "../../../src/client/api/types.js";
import { DELTA_BOOKINGS_90_DAYS } from "../../fixtures/delta-itinerary.js";
import { ApiError } from "../../../src/client/api/client.js";

function asRole(role: Identity["role"], ui: ReactNode) {
  const me = async () => ({
    userId: "u1",
    email: "badger@example.com",
    householdId: "hh-a",
    role,
  });
  return render(<IdentityProvider api={{ me } as never}>{ui}</IdentityProvider>);
}

function setup(role: Identity["role"] = "owner") {
  const file = vi.fn(async () => ({
    inboundEmailId: "email-1",
    status: "extracted" as const,
    error: null,
    bookings: DELTA_BOOKINGS_90_DAYS,
  }));
  const api = {
    imports: {
      file,
      pending: vi.fn(async () => []),
      accept: vi.fn(),
      createTrip: vi.fn(),
      dismiss: vi.fn(),
    },
    trips: { list: vi.fn(async () => []) },
  };
  asRole(role, <Import api={api as never} />);
  return { api, file };
}

describe("Import page", () => {
  it("explains quota exhaustion after a file upload", async () => {
    const { file } = setup();
    file.mockRejectedValueOnce(new ApiError("quota", 429));
    await userEvent.upload(
      screen.getByLabelText("Drop a confirmation here, or browse"),
      new File(["%PDF"], "trip.pdf", { type: "application/pdf" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Import file" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/quota is exhausted/i);
    expect(alert).toHaveTextContent(/reset.*Anthropic API key/i);
    expect(alert).not.toHaveTextContent(/went wrong reaching/i);
  });

  it("uploads a PDF and previews every extracted draft", async () => {
    const { file } = setup();
    const pdf = new File(["%PDF-1.4"], "delta-trip.pdf", { type: "application/pdf" });
    await userEvent.upload(screen.getByLabelText("Drop a confirmation here, or browse"), pdf);
    await userEvent.click(screen.getByRole("button", { name: "Import file" }));

    expect(file).toHaveBeenCalledWith(pdf);
    expect(await screen.findByText("3 drafts ready for review")).toBeInTheDocument();
    for (const booking of DELTA_BOOKINGS_90_DAYS) {
      expect(screen.getByText(booking.title)).toBeInTheDocument();
    }
  });

  it("accepts an EML message through the same upload control", async () => {
    const { file } = setup();
    const eml = new File(["Subject: Trip\r\n\r\nConfirmation TRIP90"], "trip.eml", {
      type: "message/rfc822",
    });
    const picker = screen.getByLabelText("Drop a confirmation here, or browse");
    expect(picker).toHaveAttribute("accept", ".pdf,.eml,application/pdf,message/rfc822");
    await userEvent.upload(picker, eml);
    await userEvent.click(screen.getByRole("button", { name: "Import file" }));

    expect(file).toHaveBeenCalledWith(eml);
    expect(await screen.findByText("3 drafts ready for review")).toBeInTheDocument();
  });

  it("requires a file and reports an upload failure", async () => {
    const { file } = setup();
    await userEvent.click(screen.getByRole("button", { name: "Import file" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/choose a PDF or EML/i);
    expect(file).not.toHaveBeenCalled();

    file.mockRejectedValueOnce(new ApiError("/api/imports/file failed", 422));
    await userEvent.upload(
      screen.getByLabelText("Drop a confirmation here, or browse"),
      new File(["%PDF"], "trip.pdf", { type: "application/pdf" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Import file" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not read that file/i);
  });

  it("does not offer file import to a viewer", async () => {
    setup("viewer");
    expect(await screen.findByText("Owners and admins only")).toBeInTheDocument();
    expect(screen.queryByLabelText("Drop a confirmation here, or browse")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Import file" })).not.toBeInTheDocument();
  });

  it("shows a dedicated Email extractions tab with filtering and inline Retry extraction", async () => {
    const emails = [
      {
        id: "ie-1",
        from: "reservations@hotel.example.com",
        to: "olive-osprey@thetravelhq.app",
        subject: "Fwd: Your Jun-01-2030 Confirmation #TEST000123",
        status: "failed" as const,
        error: "Extraction failed: The model found no bookings in this email",
        receivedAt: "2026-12-06T20:00:00.000Z",
      },
      {
        id: "ie-2",
        from: "airline@example.com",
        to: "olive-osprey@thetravelhq.app",
        subject: "Delta Flight Receipt",
        status: "extracted" as const,
        error: null,
        receivedAt: "2026-12-05T18:00:00.000Z",
      },
    ];
    let currentEmails = [...emails];
    const list = vi.fn(async () => currentEmails);
    const reextract = vi.fn(async () => {
      currentEmails = [{ ...emails[0]!, status: "extracted", error: null }, emails[1]!];
      return {
        inboundEmailId: "ie-1",
        status: "extracted" as const,
        error: null,
        bookings: DELTA_BOOKINGS_90_DAYS.slice(0, 1),
      };
    });
    const api = {
      imports: {
        file: vi.fn(),
        pending: vi.fn(async () => []),
        accept: vi.fn(),
        createTrip: vi.fn(),
        dismiss: vi.fn(),
        reextract,
      },
      inboundEmails: { list, get: vi.fn() },
      trips: { list: vi.fn(async () => []) },
    };

    asRole("owner", <Import api={api as never} />);

    // Failed badge appears on the Email extractions tab.
    expect(await screen.findByLabelText("1 failed")).toBeInTheDocument();

    // Switch to the Email extractions tab.
    await userEvent.click(screen.getByRole("tab", { name: /email extractions/i }));
    expect(
      await screen.findByText("Fwd: Your Jun-01-2030 Confirmation #TEST000123"),
    ).toBeInTheDocument();
    expect(screen.getByText("Delta Flight Receipt")).toBeInTheDocument();

    // Filter to Failed only.
    await userEvent.click(screen.getByRole("button", { name: /failed/i }));
    expect(screen.getByText("Fwd: Your Jun-01-2030 Confirmation #TEST000123")).toBeInTheDocument();
    expect(screen.queryByText("Delta Flight Receipt")).not.toBeInTheDocument();

    // Click inline Retry extraction.
    await userEvent.click(screen.getByRole("button", { name: /retry extraction/i }));
    expect(reextract).toHaveBeenCalledWith("ie-1");

    // Switch back to All so we see the updated row and its Review drafts shortcut.
    await userEvent.click(screen.getByRole("button", { name: /all/i }));
    expect(await screen.findByText(/extracted 1 booking/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /review drafts/i }));
    expect(screen.getByRole("tab", { name: /upload & review/i })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("surfaces rejected emails with an attention badge, empty-queue callout, tag-warn pill, and one-click Allow sender", async () => {
    const rejectedEmail = {
      id: "ie-rej-1",
      from: "Alex.Personal@Example.com",
      to: "amber-otter@ingest.example.com",
      subject: "Flight Confirmation: SFO to NRT (JL 057)",
      status: "rejected" as const,
      error:
        "sender is not on the household allowlist; Cloudflare authentication verdict unavailable",
      receivedAt: "2026-12-12T20:15:00.000Z",
    };
    const extractedEmail = {
      id: "ie-ext-1",
      from: "airline@example.com",
      to: "amber-otter@ingest.example.com",
      subject: "Hotel Confirmation",
      status: "extracted" as const,
      error: null,
      receivedAt: "2026-12-11T18:00:00.000Z",
    };
    let currentAllowlist = ["airline@example.com"];
    const settingsGet = vi.fn(async () => ({
      forwardAddress: "amber-otter@ingest.example.com",
      senderAllowlist: [...currentAllowlist],
      aiModel: "@cf/meta/llama-3.1-8b-instruct",
      aiMaxTokens: 4096,
      aiProvider: "workers-ai" as const,
      anthropicModel: "claude-sonnet-4-5",
      anthropicKeyConfigured: false,
      extractionInstructions: "",
    }));
    const settingsUpdate = vi.fn(async (input: { senderAllowlist?: string[] }) => {
      currentAllowlist = input.senderAllowlist ?? currentAllowlist;
      return {
        forwardAddress: "amber-otter@ingest.example.com",
        senderAllowlist: [...currentAllowlist],
        aiModel: "@cf/meta/llama-3.1-8b-instruct",
        aiMaxTokens: 4096,
        aiProvider: "workers-ai" as const,
        anthropicModel: "claude-sonnet-4-5",
        anthropicKeyConfigured: false,
        extractionInstructions: "",
      };
    });

    const api = {
      imports: {
        file: vi.fn(),
        pending: vi.fn(async () => []),
        accept: vi.fn(),
        createTrip: vi.fn(),
        dismiss: vi.fn(),
      },
      inboundEmails: {
        list: vi.fn(async () => [rejectedEmail, extractedEmail]),
        get: vi.fn(),
      },
      settings: {
        get: settingsGet,
        update: settingsUpdate,
      },
      trips: { list: vi.fn(async () => []) },
    };

    asRole("owner", <Import api={api as never} />);

    // Attention badge counts rejected emails.
    expect(await screen.findByLabelText("1 needs attention")).toBeInTheDocument();

    // Empty review queue shows the rejected callout and jumps directly to the Rejected filter.
    expect(await screen.findByText(/1 forwarded email was rejected/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /view rejected emails/i }));

    expect(screen.getByRole("tab", { name: /email extractions/i })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(await screen.findByRole("button", { name: /rejected/i })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByText("Flight Confirmation: SFO to NRT (JL 057)")).toBeInTheDocument();
    expect(screen.queryByText("Hotel Confirmation")).not.toBeInTheDocument();

    // Rejected status pill uses tag-warn.
    const pill = screen.getByText("rejected");
    expect(pill).toHaveClass("tag-warn");

    // Plain-language guidance is shown, with raw message in expandable technical details.
    expect(
      screen.getByText(/alex\.personal@example\.com is not on your household allowlist/i),
    ).toBeInTheDocument();
    expect(screen.getByText("Technical details")).toBeInTheDocument();

    // One-click Allow sender appends the normalized exact address and shows confirmation.
    const allowButton = screen.getByRole("button", { name: /allow sender/i });
    await userEvent.click(allowButton);

    expect(settingsUpdate).toHaveBeenCalledWith({
      senderAllowlist: ["airline@example.com", "alex.personal@example.com"],
    });
    expect(
      await screen.findByText(/allowed alex\.personal@example\.com\. re-forward the confirmation/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /allow sender/i })).not.toBeInTheDocument();
  });

  it("allows admins to allowlist senders, shows already-allowed note, and omits button on DMARC/DKIM failures", async () => {
    const emails = [
      {
        id: "ie-admin-1",
        from: "new.sender@example.com",
        to: "amber-otter@ingest.example.com",
        subject: "Admin allowlist test",
        status: "rejected" as const,
        error: "sender is not on the household allowlist",
        receivedAt: "2026-12-12T20:15:00.000Z",
      },
      {
        id: "ie-already-1",
        from: "already@example.com",
        to: "amber-otter@ingest.example.com",
        subject: "Already allowed sender",
        status: "rejected" as const,
        error: "sender is not on the household allowlist",
        receivedAt: "2026-12-12T19:15:00.000Z",
      },
      {
        id: "ie-dmarc-1",
        from: "authfail@example.com",
        to: "amber-otter@ingest.example.com",
        subject: "DMARC failure",
        status: "rejected" as const,
        error: "sender did not pass DMARC/SPF authentication",
        receivedAt: "2026-12-12T18:15:00.000Z",
      },
    ];
    let currentAllowlist = ["already@example.com"];
    const settingsUpdate = vi.fn(async (input: { senderAllowlist?: string[] }) => {
      currentAllowlist = input.senderAllowlist ?? currentAllowlist;
      return {
        forwardAddress: "amber-otter@ingest.example.com",
        senderAllowlist: [...currentAllowlist],
        aiModel: "@cf/meta/llama-3.1-8b-instruct",
        aiMaxTokens: 4096,
        aiProvider: "workers-ai" as const,
        anthropicModel: "claude-sonnet-4-5",
        anthropicKeyConfigured: false,
        extractionInstructions: "",
      };
    });
    const api = {
      imports: {
        file: vi.fn(),
        pending: vi.fn(async () => []),
        accept: vi.fn(),
        createTrip: vi.fn(),
        dismiss: vi.fn(),
      },
      inboundEmails: {
        list: vi.fn(async () => emails),
        get: vi.fn(),
      },
      settings: {
        get: vi.fn(async () => ({
          forwardAddress: "amber-otter@ingest.example.com",
          senderAllowlist: [...currentAllowlist],
          aiModel: "@cf/meta/llama-3.1-8b-instruct",
          aiMaxTokens: 4096,
          aiProvider: "workers-ai" as const,
          anthropicModel: "claude-sonnet-4-5",
          anthropicKeyConfigured: false,
          extractionInstructions: "",
        })),
        update: settingsUpdate,
      },
      trips: { list: vi.fn(async () => []) },
    };

    asRole("admin", <Import api={api as never} initialTab="extractions" />);

    expect(await screen.findByText("Admin allowlist test")).toBeInTheDocument();
    // Only the unallowlisted sender gets an Allow sender button.
    const allowButtons = screen.getAllByRole("button", { name: /allow sender/i });
    expect(allowButtons).toHaveLength(1);

    // Already-allowed sender shows re-forward note.
    expect(
      screen.getByText(/already@example\.com is already on your household allowlist/i),
    ).toBeInTheDocument();

    // DMARC failure shows plain-language authentication guidance.
    expect(
      screen.getByText(/authfail@example\.com failed DMARC or SPF email authentication/i),
    ).toBeInTheDocument();

    await userEvent.click(allowButtons[0]!);
    expect(settingsUpdate).toHaveBeenCalledWith({
      senderAllowlist: ["already@example.com", "new.sender@example.com"],
    });
  });

  it("clears the copy-confirmation timer on repeated clicks and unmount", async () => {
    const copy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: copy },
    });
    const api = {
      settings: {
        get: vi.fn(async () => ({ forwardAddress: "trip@ingest.example.com" })),
      },
      inboundEmails: { list: vi.fn(async () => []) },
      imports: {
        file: vi.fn(),
        pending: vi.fn(async () => []),
        accept: vi.fn(),
        createTrip: vi.fn(),
        dismiss: vi.fn(),
      },
      trips: { list: vi.fn(async () => []) },
    };

    const { unmount } = asRole("owner", <Import api={api as never} />);
    const btn = await screen.findByRole("button", {
      name: /Forward to trip@ingest\.example\.com/i,
    });

    vi.useFakeTimers();
    try {
      await act(async () => {
        fireEvent.click(btn);
        await Promise.resolve();
      });
      expect(copy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);

      await act(async () => {
        fireEvent.click(btn);
        await Promise.resolve();
      });
      expect(copy).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(1);

      unmount();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
