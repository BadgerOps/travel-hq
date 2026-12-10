import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { InviteLanding, takeInviteToken } from "../../../src/client/components/InviteLanding.js";
import { ApiError, createApi } from "../../../src/client/api/client.js";

/**
 * Re-review finding 2: an invite link is /invite#<token>. The fragment is
 * never sent over HTTP, so the token must reach the server only in a JSON
 * body -- and must not linger in the address bar or history.
 */
describe("takeInviteToken", () => {
  function fakeLocation(pathname: string, hash: string) {
    return { pathname, hash } as Location;
  }

  it("reads the fragment and immediately erases it from history", () => {
    const replaceState = vi.fn();
    const token = takeInviteToken(fakeLocation("/invite", "#abc_DEF-123"), {
      state: null,
      replaceState,
    } as unknown as History);
    expect(token).toBe("abc_DEF-123");
    expect(replaceState).toHaveBeenCalledWith(null, "", "/invite");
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

describe("InviteLanding", () => {
  it("sends nothing until Continue, then posts the token and follows the server to Google", async () => {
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
  });

  it("explains an incomplete link instead of offering sign-in", () => {
    render(<InviteLanding token={null} />);
    expect(screen.getByText("Invite link incomplete")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("says what to do when the server refuses", async () => {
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

describe("InviteLanding with email + password", () => {
  const methods = vi.fn(async () => ({ google: true, password: true }));

  it("opens on sign-up and sends the invite with the new account", async () => {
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

  it("lets an existing member sign in with their password and the invite", async () => {
    const login = vi.fn(async () => ({ ok: true as const, next: "/" }));
    render(
      <InviteLanding
        token="tok-3"
        api={{ auth: { methods, login, startInvite: vi.fn() } } as never}
        navigate={vi.fn()}
      />,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Sign in", pressed: false }));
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
