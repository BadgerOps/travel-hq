import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { AuthGate } from "../../../src/client/components/AuthGate.js";
import { IdentityProvider } from "../../../src/client/api/identity.js";
import { ApiError, setActiveHousehold } from "../../../src/client/api/client.js";

/**
 * Review finding 8: a 401 must offer the recovery this deployment actually
 * supports. Behind Cloudflare Access, /auth/google/start is a 404, so a
 * "Sign in with Google" link there is a dead end.
 */
beforeAll(async () => {
  // Warm Vitest's on-demand transform of SignInScreen (+ @phosphor-icons/react)
  // before individual test timers start so React.lazy does not time out under
  // CI CPU contention.
  await import("../../../src/client/components/auth/SignInScreen.js");
}, 15_000);

afterEach(() => setActiveHousehold(null));

function renderSignedOut(
  signIn: "google" | "access" | undefined,
  methods?: { google: boolean; password: boolean },
) {
  const unauthorized = () =>
    Promise.reject(
      new ApiError(
        "/api/households failed: Unauthorized",
        401,
        "Unauthorized",
        undefined,
        signIn,
        undefined,
        undefined,
        methods,
      ),
    );
  const api = {
    me: unauthorized,
    households: { list: unauthorized, select: unauthorized, create: unauthorized },
  };
  render(
    <IdentityProvider api={api as never}>
      <AuthGate api={api as never}>
        <p>app</p>
      </AuthGate>
    </IdentityProvider>,
  );
}

describe("AuthGate signed-out recovery (#85)", () => {
  it("behind Cloudflare Access, offers a reload and never a Google sign-in link", async () => {
    renderSignedOut("access");
    expect(await screen.findByRole("button", { name: "Reload to sign in" })).toBeInTheDocument();
    expect(screen.queryByText("Sign in with Google")).not.toBeInTheDocument();
    expect(document.querySelector('a[href^="/auth/google"]')).toBeNull();
  });

  it("when the server does not say, falls back to the reload (never a 404 link)", async () => {
    renderSignedOut(undefined);
    expect(await screen.findByRole("button", { name: "Reload to sign in" })).toBeInTheDocument();
    expect(screen.queryByText("Sign in with Google")).not.toBeInTheDocument();
  });

  it('an older server that only says "google" gets Google and no password form', async () => {
    renderSignedOut("google");
    const link = await screen.findByRole("link", { name: "Continue with Google" });
    expect(link.getAttribute("href")).toMatch(/^\/auth\/google\/start\?next=/);
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign up" })).not.toBeInTheDocument();
  });

  it("offers Google and email + password, with a Sign up button, when the server names both", async () => {
    window.history.pushState(null, "", "/trips/t1?tab=day");
    renderSignedOut("google", { google: true, password: true });
    const link = await screen.findByRole("link", { name: "Continue with Google" });
    expect(link.getAttribute("href")).toBe(
      `/auth/google/start?next=${encodeURIComponent("/trips/t1?tab=day")}`,
    );
    expect(screen.getByLabelText("Email")).toBeInTheDocument();
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign up" })).toBeInTheDocument();
    window.history.pushState(null, "", "/");
  });

  it("opens straight on the sign-up form at /signup", async () => {
    window.history.pushState(null, "", "/signup");
    renderSignedOut("google", { google: false, password: true });
    expect(await screen.findByRole("heading", { name: "Create your account" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Google/ })).not.toBeInTheDocument();
    window.history.pushState(null, "", "/");
  });
});
