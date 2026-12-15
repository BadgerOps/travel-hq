import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  clearPendingInvite,
  InviteLanding,
  PENDING_INVITE_KEY,
  PENDING_INVITE_TTL_MS,
  takeInviteToken,
} from "../../../src/client/components/InviteLanding.js";
import {
  ApiError,
  createApi,
  getActiveHousehold,
  setActiveHousehold,
} from "../../../src/client/api/client.js";

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.pushState(null, "", "/");
});

afterEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.pushState(null, "", "/");
});

/**
 * Re-review finding 2: an invite link is /invite#<token>. The fragment is
 * never sent over HTTP, so the token must reach the server only in a JSON
 * body -- and must not linger in the address bar or history.
 */
describe("takeInviteToken", () => {
  function fakeLocation(pathname: string, hash: string, search = "") {
    return { pathname, hash, search } as Location;
  }

  beforeEach(() => {
    clearPendingInvite();
  });

  it("reads the fragment, erases it from history, and persists it in tab-scoped sessionStorage (never localStorage)", () => {
    const replaceState = vi.fn();
    const token = takeInviteToken(fakeLocation("/invite", "#abc_DEF-123"), {
      state: null,
      replaceState,
    } as unknown as History);
    expect(token).toBe("abc_DEF-123");
    expect(replaceState).toHaveBeenCalledWith(null, "", "/invite");
    expect(window.sessionStorage.getItem(PENDING_INVITE_KEY)).toContain("abc_DEF-123");
    expect(window.localStorage.length).toBe(0);
    expect(window.localStorage.getItem(PENDING_INVITE_KEY)).toBeNull();
  });

  it("restores the tab-scoped invite token when returning to /invite?auth_error=... without a fragment and preserves the query string", () => {
    const replaceState = vi.fn();
    const hist = { state: null, replaceState } as unknown as History;
    const now = 10_000;
    expect(
      takeInviteToken(fakeLocation("/invite", "#saved-tok"), hist, window.sessionStorage, now),
    ).toBe("saved-tok");

    const restored = takeInviteToken(
      fakeLocation("/invite", "", "?auth_error=email_mismatch"),
      hist,
      window.sessionStorage,
      now + 1_000,
    );
    expect(restored).toBe("saved-tok");
    expect(replaceState).toHaveBeenLastCalledWith(null, "", "/invite?auth_error=email_mismatch");
  });

  it("restores the token on reload within the 30-minute window and drops it once expired", () => {
    const hist = { state: null, replaceState: vi.fn() } as unknown as History;
    const t0 = 1_700_000_000_000;
    expect(
      takeInviteToken(fakeLocation("/invite", "#tok-reload"), hist, window.sessionStorage, t0),
    ).toBe("tok-reload");

    // Reload with no hash within 30 minutes restores the token.
    expect(
      takeInviteToken(
        fakeLocation("/invite", ""),
        hist,
        window.sessionStorage,
        t0 + PENDING_INVITE_TTL_MS - 1000,
      ),
    ).toBe("tok-reload");

    // After 30 minutes, the stored token is expired and cleared.
    expect(
      takeInviteToken(
        fakeLocation("/invite", "", "?auth_error=email_mismatch"),
        hist,
        window.sessionStorage,
        t0 + PENDING_INVITE_TTL_MS + 1,
      ),
    ).toBeNull();
    expect(window.sessionStorage.getItem(PENDING_INVITE_KEY)).toBeNull();
  });

  it("returns null (and still clears) for a missing or malformed fragment", () => {
    const replaceState = vi.fn();
    const hist = { state: null, replaceState } as unknown as History;
    expect(takeInviteToken(fakeLocation("/invite", ""), hist)).toBeNull();
    expect(takeInviteToken(fakeLocation("/invite", "#%E0%A4%A"), hist)).toBeNull();
    expect(replaceState).toHaveBeenCalledTimes(2);
  });

  it("ignores other pages", () => {
    const replaceState = vi.fn();
    expect(
      takeInviteToken(fakeLocation("/trips", "#x"), {
        state: null,
        replaceState,
      } as unknown as History),
    ).toBeNull();
    expect(replaceState).not.toHaveBeenCalled();
  });

  it("really clears the jsdom address bar", () => {
    window.history.pushState(null, "", "/invite#real-token");
    expect(takeInviteToken()).toBe("real-token");
    expect(window.location.hash).toBe("");
    expect(window.location.pathname).toBe("/invite");
    window.history.pushState(null, "", "/");
  });
});

describe("InviteLanding OIDC error recovery", () => {
  const methods = vi.fn(async () => ({ google: true, password: true, emailCode: true }));

  it("strips auth_error on mount, shows the wrong-account alert on Sign in, and retries Google with the stored invite token", async () => {
    window.history.pushState(null, "", "/invite#tok-retry");
    const saved = takeInviteToken();
    expect(saved).toBe("tok-retry");

    window.history.pushState(null, "", "/invite?auth_error=email_mismatch");
    const restored = takeInviteToken();
    expect(restored).toBe("tok-retry");

    const startInvite = vi.fn(async () => ({
      url: "https://accounts.google.com/o/oauth2/v2/auth?retry=1",
    }));
    const navigate = vi.fn();
    render(
      <InviteLanding
        token={restored}
        api={{ auth: { methods, startInvite } } as never}
        navigate={navigate}
      />,
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Wrong Google account/);
    expect(window.location.search).toBe("");
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
    expect(startInvite).toHaveBeenCalledWith("tok-retry", "/");
    expect(navigate).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/v2/auth?retry=1");
  });

  it("lets a user who hit email_not_authoritative finish invite redemption with email and password and clears sessionStorage", async () => {
    window.history.pushState(null, "", "/invite#tok-pw");
    const saved = takeInviteToken();
    window.history.pushState(null, "", "/invite?auth_error=email_not_authoritative");
    const login = vi.fn(async () => ({ ok: true as const, next: "/" }));
    const navigate = vi.fn();

    render(
      <InviteLanding
        token={saved}
        api={{ auth: { methods, login, startInvite: vi.fn() } } as never}
        navigate={navigate}
      />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(/Can't confirm this email address/);
    await userEvent.type(screen.getByLabelText("Email"), "jordan@corp.example");
    await userEvent.type(screen.getByLabelText("Password"), "a long enough passphrase");
    const submit = screen
      .getAllByRole("button", { name: "Sign in" })
      .find((b) => b.getAttribute("type") === "submit")!;
    await userEvent.click(submit);

    expect(login).toHaveBeenCalledWith({
      email: "jordan@corp.example",
      password: "a long enough passphrase",
      next: "/",
      invite: "tok-pw",
    });
    expect(window.sessionStorage.getItem(PENDING_INVITE_KEY)).toBeNull();
    expect(navigate).toHaveBeenCalledWith("/");
  });

  it("clears sessionStorage and shows a back-to-sign-in link when auth_error is invite_invalid", async () => {
    window.history.pushState(null, "", "/invite#tok-dead");
    const saved = takeInviteToken();
    expect(window.sessionStorage.getItem(PENDING_INVITE_KEY)).toBeTruthy();

    window.history.pushState(null, "", "/invite?auth_error=invite_invalid");
    const navigate = vi.fn();
    render(<InviteLanding token={saved} navigate={navigate} />);

    expect(await screen.findByRole("alert")).toHaveTextContent(/Invite link no longer valid/);
    expect(window.location.search).toBe("");
    expect(window.sessionStorage.getItem(PENDING_INVITE_KEY)).toBeNull();
    expect(screen.queryByRole("button", { name: "Continue with Google" })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("link", { name: "Back to standard sign-in" }));
    expect(navigate).toHaveBeenCalledWith("/");
  });

  it("shows the error alert and prompts to reopen the invite link when sessionStorage is empty", async () => {
    window.history.pushState(null, "", "/invite?auth_error=email_mismatch");
    render(<InviteLanding token={null} navigate={vi.fn()} />);

    expect(await screen.findByRole("alert")).toHaveTextContent(/Wrong Google account/);
    expect(screen.getByText(/Reopen your invite link/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to standard sign-in" })).toBeInTheDocument();
  });

  it("clears stored invite token when clicking Back to standard sign-in from the active invite card", async () => {
    window.history.pushState(null, "", "/invite#tok-dismiss");
    const saved = takeInviteToken();
    const navigate = vi.fn();
    render(
      <InviteLanding
        token={saved}
        api={{ auth: { methods, startInvite: vi.fn() } } as never}
        navigate={navigate}
      />,
    );

    await userEvent.click(await screen.findByRole("button", { name: "Back to standard sign-in" }));
    expect(window.sessionStorage.getItem(PENDING_INVITE_KEY)).toBeNull();
    expect(navigate).toHaveBeenCalledWith("/");
    clearPendingInvite();
  });
});

describe("InviteLanding", () => {
  beforeEach(() => {
    clearPendingInvite();
    setActiveHousehold(null);
  });

  it("shows LoadingState with role=status while session or auth methods are loading", () => {
    const pendingPreview = vi.fn(() => new Promise(() => {}));
    render(
      <InviteLanding
        token="tok-loading"
        api={
          {
            auth: { methods: vi.fn(() => new Promise(() => {})) },
            account: { invites: { preview: pendingPreview, redeem: vi.fn() } },
          } as never
        }
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(/Checking invite/i);
  });

  it("sends nothing until Continue, then posts the token and preserves sessionStorage for Google Back navigation", async () => {
    window.sessionStorage.setItem(
      PENDING_INVITE_KEY,
      JSON.stringify({ token: "tok-1", expiresAt: Date.now() + 60_000 }),
    );
    const startInvite = vi.fn(async () => ({
      url: "https://accounts.google.com/o/oauth2/v2/auth?x=1",
    }));
    const navigate = vi.fn();
    render(
      <InviteLanding token="tok-1" api={{ auth: { startInvite } } as never} navigate={navigate} />,
    );
    expect(startInvite).not.toHaveBeenCalled();
    await userEvent.click(await screen.findByRole("button", { name: "Continue with Google" }));
    expect(startInvite).toHaveBeenCalledWith("tok-1", "/");
    expect(navigate).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/v2/auth?x=1");
    // External OIDC redirect keeps the tab-scoped invite intact so browser Back still works.
    expect(window.sessionStorage.getItem(PENDING_INVITE_KEY)).toContain("tok-1");
  });

  it("renders branded auth chrome with recovery guidance and a link to / when token is missing", () => {
    render(<InviteLanding token={null} />);
    expect(screen.getByText("Travel HQ")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Invite link incomplete" })).toBeInTheDocument();
    const signInLink = screen.getByRole("link", { name: "Go to Sign in" });
    expect(signInLink).toHaveAttribute("href", "/");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("says what to do when the server refuses Google invite start", async () => {
    const startInvite = vi.fn(async () => {
      throw new ApiError("x", 403, "Cross-site request refused");
    });
    render(
      <InviteLanding token="tok-1" api={{ auth: { startInvite } } as never} navigate={vi.fn()} />,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Continue with Google" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Open the invite link again/);
  });
});

describe("InviteLanding when signed in", () => {
  beforeEach(() => {
    clearPendingInvite();
    setActiveHousehold("hh-old");
  });

  it("previews a matching household invite and accepts it in one click", async () => {
    window.sessionStorage.setItem(
      PENDING_INVITE_KEY,
      JSON.stringify({ token: "tok-match", expiresAt: Date.now() + 60_000 }),
    );
    const preview = vi.fn(async () => ({
      kind: "join_household" as const,
      email: "alex@example.com",
      householdName: "The Smiths",
      role: "admin" as const,
      inviterName: "Jordan",
      expiresAt: "2026-12-27T00:00:00.000Z",
    }));
    const redeem = vi.fn(async () => ({ householdId: "hh-smiths" }));
    const navigate = vi.fn();

    render(
      <InviteLanding
        token="tok-match"
        api={
          {
            auth: { logout: vi.fn(), methods: vi.fn() },
            account: { invites: { preview, redeem } },
          } as never
        }
        navigate={navigate}
      />,
    );

    expect(await screen.findByRole("heading", { name: "Join The Smiths" })).toBeInTheDocument();
    expect(screen.getByText(/Jordan invited/i)).toBeInTheDocument();
    expect(screen.getByText(/to join The Smiths as an Admin/i)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Accept invite" }));
    expect(redeem).toHaveBeenCalledWith("tok-match");
    expect(getActiveHousehold()).toBe("hh-smiths");
    expect(window.sessionStorage.getItem(PENDING_INVITE_KEY)).toBeNull();
    expect(navigate).toHaveBeenCalledWith("/");
  });

  it("clears pending invite and navigates home on Not now", async () => {
    window.sessionStorage.setItem(
      PENDING_INVITE_KEY,
      JSON.stringify({ token: "tok-not-now", expiresAt: Date.now() + 60_000 }),
    );
    const preview = vi.fn(async () => ({
      kind: "join_household" as const,
      email: "alex@example.com",
      householdName: "The Smiths",
      role: "viewer" as const,
      inviterName: null,
      expiresAt: "2026-12-27T00:00:00.000Z",
    }));
    const navigate = vi.fn();

    render(
      <InviteLanding
        token="tok-not-now"
        api={
          {
            auth: { logout: vi.fn(), methods: vi.fn() },
            account: { invites: { preview, redeem: vi.fn() } },
          } as never
        }
        navigate={navigate}
      />,
    );

    await userEvent.click(await screen.findByRole("button", { name: "Not now" }));
    expect(window.sessionStorage.getItem(PENDING_INVITE_KEY)).toBeNull();
    expect(navigate).toHaveBeenCalledWith("/");
  });

  it("shows a mismatch screen and lets the user sign out without losing the tab-scoped token", async () => {
    window.sessionStorage.setItem(
      PENDING_INVITE_KEY,
      JSON.stringify({ token: "tok-mismatch", expiresAt: Date.now() + 60_000 }),
    );
    const preview = vi.fn(async () => {
      throw new ApiError(
        "/api/account/invites/preview failed",
        403,
        "This invite was sent to a different email address",
        undefined,
        undefined,
        "email_mismatch",
      );
    });
    const logout = vi.fn(async () => {});
    const methods = vi.fn(async () => ({ google: true, password: true }));
    const signInMethods = vi.fn(async () => ({ email: "wrong@example.com" }));

    render(
      <InviteLanding
        token="tok-mismatch"
        api={
          {
            auth: { logout, methods, startInvite: vi.fn() },
            account: { invites: { preview, redeem: vi.fn() }, signInMethods },
          } as never
        }
        navigate={vi.fn()}
      />,
    );

    expect(
      await screen.findByRole("heading", { name: "Wrong account for this invite" }),
    ).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Sign out and switch account" }));
    expect(logout).toHaveBeenCalledTimes(1);
    expect(getActiveHousehold()).toBeNull();
    // Token remains intact in sessionStorage after signing out.
    expect(window.sessionStorage.getItem(PENDING_INVITE_KEY)).toContain("tok-mismatch");
    // Transitions to signed-out SignInScreen.
    expect(
      await screen.findByRole("heading", { name: "You've been invited to Travel HQ" }),
    ).toBeInTheDocument();
  });

  it("clears the stored token and renders an invalid-link screen on 404 preview", async () => {
    window.sessionStorage.setItem(
      PENDING_INVITE_KEY,
      JSON.stringify({ token: "tok-expired", expiresAt: Date.now() + 60_000 }),
    );
    const preview = vi.fn(async () => {
      throw new ApiError("not found", 404, "This invite link is no longer valid");
    });
    render(
      <InviteLanding
        token="tok-expired"
        api={
          {
            auth: { methods: vi.fn() },
            account: { invites: { preview, redeem: vi.fn() } },
          } as never
        }
      />,
    );
    expect(
      await screen.findByRole("heading", { name: "This invite link is no longer valid" }),
    ).toBeInTheDocument();
    expect(window.sessionStorage.getItem(PENDING_INVITE_KEY)).toBeNull();
    expect(screen.getByRole("link", { name: "Go to Travel HQ" })).toHaveAttribute("href", "/");
  });
});

describe("InviteLanding with email + password (signed out)", () => {
  const methods = vi.fn(async () => ({ google: true, password: true }));

  beforeEach(() => {
    clearPendingInvite();
  });

  it("defaults to sign-in so existing users can sign in immediately, with a Create an account toggle", async () => {
    const login = vi.fn(async () => ({ ok: true as const, next: "/" }));
    const navigate = vi.fn();
    window.sessionStorage.setItem(
      PENDING_INVITE_KEY,
      JSON.stringify({ token: "tok-3", expiresAt: Date.now() + 60_000 }),
    );
    const preview = vi.fn(async () => {
      throw new ApiError("unauth", 401, "Unauthorized", undefined, "google", undefined, undefined, {
        google: true,
        password: true,
        emailCode: true,
      });
    });
    render(
      <InviteLanding
        token="tok-3"
        api={
          {
            auth: { methods, login, startInvite: vi.fn() },
            account: { invites: { preview, redeem: vi.fn() } },
          } as never
        }
        navigate={navigate}
      />,
    );
    expect(await screen.findByText("You've been invited to Travel HQ")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create an account" })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Email"), "jordan@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "a long enough passphrase");
    const submit = screen
      .getAllByRole("button", { name: "Sign in" })
      .find((b) => b.getAttribute("type") === "submit")!;
    await userEvent.click(submit);
    expect(login).toHaveBeenCalledWith({
      email: "jordan@example.com",
      password: "a long enough passphrase",
      next: "/",
      invite: "tok-3",
    });
    expect(navigate).toHaveBeenCalledWith("/");
    expect(window.sessionStorage.getItem(PENDING_INVITE_KEY)).toBeNull();
  });

  it("lets a new user switch to Create an account and send the invite with the new account", async () => {
    const signup = vi.fn(async () => ({ ok: true as const, email: "jordan@example.com" }));
    const verifySignup = vi.fn(async () => ({ ok: true as const, next: "/" }));
    const navigate = vi.fn();
    render(
      <InviteLanding
        token="tok-2"
        api={{ auth: { methods, signup, verifySignup, startInvite: vi.fn() } } as never}
        navigate={navigate}
      />,
    );
    expect(await screen.findByText("You've been invited to Travel HQ")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Create an account" }));
    await userEvent.type(screen.getByLabelText("Email"), "jordan@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "a long enough passphrase");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(signup).toHaveBeenCalledWith({
      email: "jordan@example.com",
      password: "a long enough passphrase",
      invite: "tok-2",
    });
    await userEvent.type(await screen.findByLabelText("Verification code"), "418207");
    await userEvent.click(screen.getByRole("button", { name: "Verify and continue" }));
    expect(verifySignup).toHaveBeenCalledWith({
      email: "jordan@example.com",
      code: "418207",
      next: "/",
    });
    expect(navigate).toHaveBeenCalledWith("/");
  });
});

describe("api.auth.startInvite", () => {
  it("POSTs the token as JSON to /auth/google/start, never in the URL", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) =>
        new Response(JSON.stringify({ url: "https://accounts.google.com/x" })),
    );
    const result = await createApi({
      fetch: fetchMock as unknown as typeof fetch,
      household: () => null,
    }).auth.startInvite("tok-9");
    expect(result).toEqual({ url: "https://accounts.google.com/x" });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/auth/google/start");
    expect(url).not.toContain("tok-9");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ invite: "tok-9", next: "/" });
    expect((init.headers as Record<string, string>)["content-type"]).toBe("application/json");
  });
});
