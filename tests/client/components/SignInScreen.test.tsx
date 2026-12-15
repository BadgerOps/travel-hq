import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "../../../src/client/api/client.js";
import {
  SignInScreen,
  initialAuthView,
  returnPath,
} from "../../../src/client/components/auth/SignInScreen.js";

const both = { google: true, password: true };
const PASSPHRASE = "a long enough passphrase";

function submitButton(name: string): HTMLElement {
  return screen.getAllByRole("button", { name }).find((b) => b.getAttribute("type") === "submit")!;
}

describe("routing helpers", () => {
  it("picks the first screen from the address and never returns to an auth screen", () => {
    expect(initialAuthView("/signup")).toBe("signup");
    expect(initialAuthView("/forgot-password")).toBe("forgot");
    expect(initialAuthView("/trips")).toBe("signin");
    expect(returnPath({ pathname: "/signup", search: "", hash: "" })).toBe("/");
    expect(returnPath({ pathname: "/trips/t1", search: "?a=1", hash: "#x" })).toBe(
      "/trips/t1?a=1#x",
    );
    expect(
      returnPath({ pathname: "/trips/t1", search: "?a=1&auth_error=cancelled", hash: "#x" }),
    ).toBe("/trips/t1?a=1#x");
    expect(returnPath({ pathname: "/trips/t1", search: "?auth_error=expired", hash: "" })).toBe(
      "/trips/t1",
    );
  });
});

describe("SignInScreen", () => {
  it("signs in with email and password, then follows the server's next", async () => {
    const login = vi.fn(async () => ({ ok: true as const, next: "/trips" }));
    const navigate = vi.fn();
    render(
      <SignInScreen
        methods={both}
        next="/trips"
        api={{ auth: { login } } as never}
        navigate={navigate}
      />,
    );
    await userEvent.type(screen.getByLabelText("Email"), "jordan@example.com");
    await userEvent.type(screen.getByLabelText("Password"), PASSPHRASE);
    await userEvent.click(submitButton("Sign in"));
    expect(login).toHaveBeenCalledWith({
      email: "jordan@example.com",
      password: PASSPHRASE,
      next: "/trips",
    });
    expect(navigate).toHaveBeenCalledWith("/trips");
  });

  it("shows the server's message when sign-in is refused, and lets the person try again", async () => {
    const login = vi.fn(async () => {
      throw new ApiError("x", 401, "Email or password is incorrect.");
    });
    render(
      <SignInScreen
        methods={both}
        next="/"
        api={{ auth: { login } } as never}
        navigate={vi.fn()}
      />,
    );
    await userEvent.type(screen.getByLabelText("Email"), "jordan@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "wrong");
    await userEvent.click(submitButton("Sign in"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Email or password is incorrect.");
    expect(submitButton("Sign in")).toBeEnabled();
  });

  it("signs up, then verifies the emailed code, and can resend it", async () => {
    const signup = vi.fn(async () => ({ ok: true as const, email: "jordan@example.com" }));
    const resendSignup = vi.fn(async () => ({ ok: true as const, email: "jordan@example.com" }));
    const verifySignup = vi.fn(async () => ({ ok: true as const, next: "/" }));
    const navigate = vi.fn();
    render(
      <SignInScreen
        methods={both}
        next="/"
        initialView="signup"
        api={{ auth: { signup, resendSignup, verifySignup } } as never}
        navigate={navigate}
      />,
    );
    await userEvent.type(screen.getByLabelText("Your name"), "Jordan Example");
    await userEvent.type(screen.getByLabelText("Email"), "Jordan@Example.com");
    await userEvent.type(screen.getByLabelText("Password"), "too short");
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    // Checked before anything is sent.
    expect(await screen.findByRole("alert")).toHaveTextContent("Use at least 12 characters.");
    expect(signup).not.toHaveBeenCalled();

    await userEvent.clear(screen.getByLabelText("Password"));
    await userEvent.type(screen.getByLabelText("Password"), PASSPHRASE);
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));
    expect(signup).toHaveBeenCalledWith({
      name: "Jordan Example",
      email: "Jordan@Example.com",
      password: PASSPHRASE,
    });

    expect(await screen.findByRole("heading", { name: "Check your inbox" })).toBeInTheDocument();
    expect(screen.getByText("jordan@example.com")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Resend code" }));
    expect(resendSignup).toHaveBeenCalledWith("jordan@example.com");
    expect(await screen.findByRole("status")).toHaveTextContent("We sent a new code");

    await userEvent.type(screen.getByLabelText("Verification code"), "418 207");
    await userEvent.click(screen.getByRole("button", { name: "Verify and continue" }));
    expect(verifySignup).toHaveBeenCalledWith({
      email: "jordan@example.com",
      code: "418 207",
      next: "/",
    });
    expect(navigate).toHaveBeenCalledWith("/");
  });

  it("offers a Sign in instead escape action on the signup verification card", async () => {
    const signup = vi.fn(async () => ({ ok: true as const, email: "jordan@example.com" }));
    const login = vi.fn(async () => ({ ok: true as const, next: "/" }));
    render(
      <SignInScreen
        methods={both}
        next="/"
        initialView="signup"
        invite="inv-tok-1"
        api={{ auth: { signup, login } } as never}
        navigate={vi.fn()}
      />,
    );
    await userEvent.type(screen.getByLabelText("Email"), "jordan@example.com");
    await userEvent.type(screen.getByLabelText("Password"), PASSPHRASE);
    await userEvent.click(screen.getByRole("button", { name: "Create account" }));

    expect(await screen.findByRole("heading", { name: "Check your inbox" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Sign in instead" }));

    // Switched directly to Sign in with the email preserved and invite still threaded.
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeInTheDocument();
    expect(screen.getByLabelText("Email")).toHaveValue("jordan@example.com");
  });

  it("marks the length rule met as the password grows", async () => {
    render(
      <SignInScreen
        methods={both}
        next="/"
        initialView="signup"
        api={{ auth: {} } as never}
        navigate={vi.fn()}
      />,
    );
    const rule = () => screen.getByText(/At least 12 characters/).closest("li")!;
    expect(rule()).not.toHaveClass("is-met");
    await userEvent.type(screen.getByLabelText("Password"), PASSPHRASE);
    expect(rule()).toHaveClass("is-met");
  });

  it("resets a forgotten password with the emailed code", async () => {
    const forgotPassword = vi.fn(async () => ({ ok: true as const, email: "jordan@example.com" }));
    const resetPassword = vi.fn(async () => ({ ok: true as const, next: "/" }));
    const navigate = vi.fn();
    render(
      <SignInScreen
        methods={both}
        next="/"
        api={{ auth: { forgotPassword, resetPassword } } as never}
        navigate={navigate}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Forgot password?" }));
    await userEvent.type(screen.getByLabelText("Email"), "jordan@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Email me a code" }));
    expect(forgotPassword).toHaveBeenCalledWith("jordan@example.com");
    await userEvent.type(await screen.findByLabelText("Reset code"), "418207");
    await userEvent.type(screen.getByLabelText("New password"), PASSPHRASE);
    await userEvent.click(screen.getByRole("button", { name: "Save password and sign in" }));
    expect(resetPassword).toHaveBeenCalledWith({
      email: "jordan@example.com",
      code: "418207",
      password: PASSPHRASE,
      next: "/",
    });
    expect(navigate).toHaveBeenCalledWith("/");
  });

  it("threads a household invite through forgot password and reset password", async () => {
    const forgotPassword = vi.fn(async () => ({ ok: true as const, email: "jordan@example.com" }));
    const resetPassword = vi.fn(async () => ({ ok: true as const, next: "/" }));
    const navigate = vi.fn();
    render(
      <SignInScreen
        methods={both}
        next="/"
        invite="inv-tok-42"
        api={{ auth: { forgotPassword, resetPassword } } as never}
        navigate={navigate}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Forgot password?" }));
    expect(
      screen.getByText(/Your invite will be applied after you save your new password/i),
    ).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Email"), "jordan@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Email me a code" }));
    expect(
      await screen.findByText(/Your invite will be applied after you save your new password/i),
    ).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Reset code"), "418207");
    await userEvent.type(screen.getByLabelText("New password"), PASSPHRASE);
    await userEvent.click(screen.getByRole("button", { name: "Save password and sign in" }));
    expect(resetPassword).toHaveBeenCalledWith({
      email: "jordan@example.com",
      code: "418207",
      password: PASSPHRASE,
      invite: "inv-tok-42",
      next: "/",
    });
    expect(navigate).toHaveBeenCalledWith("/");
  });

  it("notes on /trip-invite email-code verification that entering the code accepts the trip invite right away", async () => {
    const startEmailCode = vi.fn(async () => ({ ok: true as const, email: "jordan@example.com" }));
    render(
      <SignInScreen
        methods={{ google: true, password: true, emailCode: true }}
        next="/trip-invite"
        api={{ auth: { startEmailCode } } as never}
        navigate={vi.fn()}
        reload={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Email link & code" }));
    await userEvent.type(screen.getByLabelText("Email"), "jordan@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Email me a sign-in link" }));
    expect(
      await screen.findByText(/Entering the 6-digit code in this tab accepts your trip invite/i),
    ).toBeInTheDocument();
  });

  it("reloads the /trip-invite tab when another tab broadcasts a magic-link sign-in", async () => {
    const listeners: Array<(event: MessageEvent) => void> = [];
    const origBC = globalThis.BroadcastChannel;
    class FakeBroadcastChannel {
      addEventListener(_type: string, fn: (event: MessageEvent) => void) {
        listeners.push(fn);
      }
      removeEventListener(_type: string, fn: (event: MessageEvent) => void) {
        const idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      }
      postMessage() {}
      close() {}
    }
    Object.defineProperty(globalThis, "BroadcastChannel", {
      configurable: true,
      value: FakeBroadcastChannel,
    });
    try {
      const reload = vi.fn();
      render(
        <SignInScreen
          methods={both}
          next="/trip-invite"
          api={{ auth: {} } as never}
          navigate={vi.fn()}
          reload={reload}
        />,
      );
      expect(listeners).toHaveLength(1);
      listeners[0]!(
        new MessageEvent("message", { data: { type: "signed-in", next: "/trip-invite" } }),
      );
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(globalThis, "BroadcastChannel", {
        configurable: true,
        value: origBC,
      });
    }
  });

  it("with only Google, shows no password form and no sign-up", () => {
    render(
      <SignInScreen
        methods={{ google: true, password: false }}
        next="/"
        initialView="signup"
        api={{ auth: {} } as never}
      />,
    );
    expect(screen.getByRole("link", { name: "Continue with Google" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign up" })).not.toBeInTheDocument();
  });

  it("signs in via one-time email link & 6-digit code", async () => {
    const startEmailCode = vi.fn(async () => ({ ok: true as const, email: "jordan@example.com" }));
    const verifyEmailCode = vi.fn(async () => ({ ok: true as const, next: "/trips" }));
    const navigate = vi.fn();

    render(
      <SignInScreen
        methods={{ google: true, password: true, emailCode: true }}
        next="/trips"
        api={{ auth: { startEmailCode, verifyEmailCode } } as never}
        navigate={navigate}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Email link & code" }));
    await userEvent.type(screen.getByLabelText("Email"), "jordan@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Email me a sign-in link" }));
    expect(startEmailCode).toHaveBeenCalledWith({ email: "jordan@example.com", next: "/trips" });

    expect(
      await screen.findByRole("heading", { level: 1, name: "Check your inbox" }),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Resend link & code" }));
    expect(startEmailCode).toHaveBeenCalledTimes(2);
    expect(startEmailCode).toHaveBeenLastCalledWith({
      email: "jordan@example.com",
      next: "/trips",
    });
    expect(await screen.findByRole("status")).toHaveTextContent(
      "We sent a fresh link and code. Use the newest email.",
    );

    await userEvent.type(screen.getByLabelText("Sign-in code"), "418 207");
    await userEvent.click(screen.getByRole("button", { name: "Sign in with code" }));
    expect(verifyEmailCode).toHaveBeenCalledWith({
      email: "jordan@example.com",
      code: "418 207",
      next: "/trips",
    });
    expect(navigate).toHaveBeenCalledWith("/trips");
  });

  it("signs in with a passkey when the browser supports WebAuthn", async () => {
    const origPkc = window.PublicKeyCredential;
    const origCreds = navigator.credentials;
    const getMock = vi.fn(async () => ({
      id: "cred-1",
      rawId: new Uint8Array([1, 2, 3]).buffer,
      type: "public-key",
      response: {
        clientDataJSON: new Uint8Array([4, 5]).buffer,
        authenticatorData: new Uint8Array([6, 7]).buffer,
        signature: new Uint8Array([8, 9]).buffer,
        userHandle: null,
      },
    }));
    Object.defineProperty(window, "PublicKeyCredential", {
      configurable: true,
      value: { isConditionalMediationAvailable: async () => false },
    });
    Object.defineProperty(navigator, "credentials", {
      configurable: true,
      value: { create: vi.fn(), get: getMock },
    });

    try {
      const passkeyOptions = vi.fn(async () => ({
        challengeId: "ch-1",
        options: { challenge: "QUFB", rpId: "trips.example.com", allowCredentials: [] },
      }));
      const verifyPasskey = vi.fn(async () => ({ ok: true as const, next: "/trips" }));
      const navigate = vi.fn();

      render(
        <SignInScreen
          methods={{ google: true, password: true, passkey: true }}
          next="/trips"
          api={{ auth: { passkeyOptions, verifyPasskey } } as never}
          navigate={navigate}
        />,
      );

      await userEvent.click(screen.getByRole("button", { name: "Sign in with a passkey" }));
      expect(passkeyOptions).toHaveBeenCalledWith({});
      expect(getMock).toHaveBeenCalledTimes(1);
      expect(verifyPasskey).toHaveBeenCalledWith({
        challengeId: "ch-1",
        credential: expect.objectContaining({ id: "cred-1", type: "public-key" }),
        next: "/trips",
      });
      expect(navigate).toHaveBeenCalledWith("/trips");
    } finally {
      Object.defineProperty(window, "PublicKeyCredential", {
        configurable: true,
        value: origPkc,
      });
      Object.defineProperty(navigator, "credentials", {
        configurable: true,
        value: origCreds,
      });
    }
  });

  it("hides email-code sign-in when emailCode is false and stays on form on 503 delivery error", async () => {
    const { unmount } = render(
      <SignInScreen
        methods={{ google: true, password: true, emailCode: false }}
        next="/"
        api={{ auth: {} } as never}
        navigate={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: "Email link & code" })).not.toBeInTheDocument();
    unmount();

    const startEmailCode = vi.fn(async () => {
      throw new ApiError("x", 503, "We couldn't send that email right now.");
    });
    render(
      <SignInScreen
        methods={{ google: true, password: true, emailCode: true }}
        next="/"
        api={{ auth: { startEmailCode } } as never}
        navigate={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Email link & code" }));
    await userEvent.type(screen.getByLabelText("Email"), "jordan@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Email me a sign-in link" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "We couldn't send that email right now.",
    );
    expect(screen.queryByRole("heading", { name: "Check your inbox" })).not.toBeInTheDocument();
  });

  it("surfaces verifyPasskey errors during conditional passkey autofill and allows retry", async () => {
    const origPkc = window.PublicKeyCredential;
    const origCreds = navigator.credentials;
    const cred = {
      id: "cred-1",
      rawId: new Uint8Array([1, 2, 3]).buffer,
      type: "public-key",
      response: {
        clientDataJSON: new Uint8Array([4, 5]).buffer,
        authenticatorData: new Uint8Array([6, 7]).buffer,
        signature: new Uint8Array([8, 9]).buffer,
        userHandle: null,
      },
    };
    const getMock = vi.fn(async () => cred);
    Object.defineProperty(window, "PublicKeyCredential", {
      configurable: true,
      value: { isConditionalMediationAvailable: async () => true },
    });
    Object.defineProperty(navigator, "credentials", {
      configurable: true,
      value: { create: vi.fn(), get: getMock },
    });

    try {
      const passkeyOptions = vi.fn(async () => ({
        challengeId: "ch-expired",
        options: { challenge: "QUFB", rpId: "trips.example.com", allowCredentials: [] },
      }));
      const verifyPasskey = vi
        .fn()
        .mockRejectedValueOnce(new ApiError("x", 400, "That passkey sign-in expired. Try again."))
        .mockResolvedValueOnce({ ok: true as const, next: "/trips" });
      const navigate = vi.fn();

      render(
        <SignInScreen
          methods={{ google: true, password: true, passkey: true }}
          next="/trips"
          api={{ auth: { passkeyOptions, verifyPasskey } } as never}
          navigate={navigate}
        />,
      );

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "That passkey sign-in expired. Try again.",
      );
      const retryBtn = screen.getByRole("button", { name: "Sign in with a passkey" });
      expect(retryBtn).toBeEnabled();
      await userEvent.click(retryBtn);
      expect(navigate).toHaveBeenCalledWith("/trips");
    } finally {
      Object.defineProperty(window, "PublicKeyCredential", {
        configurable: true,
        value: origPkc,
      });
      Object.defineProperty(navigator, "credentials", {
        configurable: true,
        value: origCreds,
      });
    }
  });

  it("preserves pasted 6-digit codes with surrounding spaces or hyphens and guards resend while in flight", async () => {
    let resolveResend!: (v: { ok: true; email: string }) => void;
    const startEmailCode = vi
      .fn()
      .mockResolvedValueOnce({ ok: true as const, email: "jordan@example.com" })
      .mockImplementationOnce(
        () =>
          new Promise<{ ok: true; email: string }>((r) => {
            resolveResend = r;
          }),
      );
    const verifyEmailCode = vi.fn(async () => ({ ok: true as const, next: "/trips" }));
    const navigate = vi.fn();

    render(
      <SignInScreen
        methods={{ google: true, password: true, emailCode: true }}
        next="/trips"
        api={{ auth: { startEmailCode, verifyEmailCode } } as never}
        navigate={navigate}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Email link & code" }));
    await userEvent.type(screen.getByLabelText("Email"), "jordan@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Email me a sign-in link" }));
    await screen.findByRole("heading", { name: "Check your inbox" });

    // Resend guard disables the control while in flight and blocks duplicate requests.
    const resendBtn = screen.getByRole("button", { name: "Resend link & code" });
    await userEvent.click(resendBtn);
    expect(screen.getByRole("button", { name: "Sending…" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Sending…" }));
    expect(startEmailCode).toHaveBeenCalledTimes(2);
    resolveResend({ ok: true, email: "jordan@example.com" });
    expect(await screen.findByRole("status")).toHaveTextContent("We sent a fresh link and code");

    // Pasting spaced and hyphenated codes preserves all 6 digits without truncation.
    const codeInput = screen.getByLabelText("Sign-in code") as HTMLInputElement;
    expect(codeInput.maxLength).toBe(20);
    fireEvent.paste(codeInput, { clipboardData: { getData: () => " 418 207 " } });
    expect(codeInput.value).toBe("418 207");
    fireEvent.paste(codeInput, { clipboardData: { getData: () => "418-207 " } });
    expect(codeInput.value).toBe("418-207");

    await userEvent.click(screen.getByRole("button", { name: "Sign in with code" }));
    expect(verifyEmailCode).toHaveBeenCalledWith({
      email: "jordan@example.com",
      code: "418-207",
      next: "/trips",
    });
    expect(navigate).toHaveBeenCalledWith("/trips");
  });

  it("hides self-serve signup and shows an invite-only notice with demo link when signupMode is invite_only and no invite is present", () => {
    render(
      <SignInScreen
        methods={{ google: true, password: true, emailCode: true, signupMode: "invite_only" }}
        next="/"
        initialView="signup"
        api={{ auth: {} } as never}
        navigate={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button", { name: "Sign up" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create an account" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Create your account" })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Sign in" })).toBeInTheDocument();

    const notice = screen.getByTestId("invite-only-notice");
    expect(notice).toHaveTextContent(/Invite-only early access/i);
    const demoLink = screen.getByRole("link", { name: /Try the interactive demo/i });
    expect(demoLink).toHaveAttribute("href", "https://thetravelhq.app/demo.html");
  });

  it("keeps full SignUpCard registration enabled on invite_only deployments when an invite token is present", () => {
    render(
      <SignInScreen
        methods={{ google: true, password: true, emailCode: true, signupMode: "invite_only" }}
        next="/"
        initialView="signup"
        invite="inv-token-123"
        api={{ auth: {} } as never}
        navigate={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Sign up" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Create your account" })).toBeInTheDocument();
    expect(screen.queryByTestId("invite-only-notice")).not.toBeInTheDocument();
  });

  it("keeps full self-serve signup enabled when signupMode is open", async () => {
    render(
      <SignInScreen
        methods={{ google: true, password: true, emailCode: true, signupMode: "open" }}
        next="/"
        api={{ auth: {} } as never}
        navigate={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Sign up" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create an account" })).toBeInTheDocument();
    expect(screen.queryByTestId("invite-only-notice")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Sign up" }));
    expect(screen.getByRole("heading", { name: "Create your account" })).toBeInTheDocument();
  });

  it("reads and strips auth_error on mount and renders an accessible alert banner for every error code", () => {
    const cases = [
      ["invite_only", /Invite only/],
      ["invite_invalid", /Invite link no longer valid/],
      ["email_mismatch", /Wrong Google account/],
      ["email_not_authoritative", /Can't confirm this email address/],
      ["subject_mismatch", /Account already linked/],
      ["cancelled", /Sign-in cancelled/],
      ["expired", /Sign-in expired/],
      ["failed", /Sign-in failed/],
    ] as const;

    for (const [code, pattern] of cases) {
      window.history.pushState(null, "", `/trips/t1?tab=days&auth_error=${code}#s`);
      const { unmount } = render(
        <SignInScreen methods={both} next="/trips/t1?tab=days#s" api={{ auth: {} } as never} />,
      );
      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent(pattern);
      expect(window.location.pathname).toBe("/trips/t1");
      expect(window.location.search).toBe("?tab=days");
      expect(window.location.hash).toBe("#s");
      unmount();
    }
    window.history.pushState(null, "", "/");
  });
});
