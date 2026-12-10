import { afterEach, describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { AuthGate } from "../../../src/client/components/AuthGate.js";
import { IdentityProvider } from "../../../src/client/api/identity.js";
import { ApiError, setActiveHousehold } from "../../../src/client/api/client.js";

/**
 * Review finding 8: a 401 must offer the recovery this deployment actually
 * supports. Behind Cloudflare Access, /auth/google/start is a 404, so a
 * "Sign in with Google" link there is a dead end.
 */
afterEach(() => setActiveHousehold(null));

function renderSignedOut(signIn: "google" | "access" | undefined) {
  const unauthorized = () =>
    Promise.reject(
      new ApiError("/api/households failed: Unauthorized", 401, "Unauthorized", undefined, signIn),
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

  it("under Google sign-in, links to /auth/google/start with a return path", async () => {
    renderSignedOut("google");
    const link = await screen.findByRole("link", { name: "Sign in with Google" });
    expect(link.getAttribute("href")).toMatch(/^\/auth\/google\/start\?next=/);
  });
});
