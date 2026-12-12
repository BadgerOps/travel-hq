import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import {
  MAGIC_SIGNIN_PATH,
  MagicSignInLanding,
  takeMagicSignInToken,
} from "../../../src/client/components/auth/MagicSignInLanding.js";
import { ApiError } from "../../../src/client/api/client.js";

describe("MagicSignInLanding", () => {
  it("reads the token from #fragment, preserves a safe next query, and wipes the fragment from history", () => {
    const replaceState = vi.fn();
    const loc = {
      pathname: MAGIC_SIGNIN_PATH,
      search: "?next=%2Ftrips%2Fabc",
      hash: "#secret-token-123",
    } as Location;
    const hist = { state: null, replaceState } as unknown as History;

    expect(takeMagicSignInToken(loc, hist)).toEqual({
      token: "secret-token-123",
      next: "/trips/abc",
    });
    expect(replaceState).toHaveBeenCalledWith(null, "", MAGIC_SIGNIN_PATH);
  });

  it("rejects open-redirect next values like //evil.example", () => {
    const replaceState = vi.fn();
    const loc = {
      pathname: MAGIC_SIGNIN_PATH,
      search: "?next=//evil.example",
      hash: "#tok",
    } as Location;
    const hist = { state: null, replaceState } as unknown as History;

    expect(takeMagicSignInToken(loc, hist)).toEqual({ token: "tok", next: "/" });
  });

  it("exchanges the token automatically, broadcasts sign-in, and navigates to the server's next path", async () => {
    const verifyMagicLink = vi.fn(async () => ({ ok: true as const, next: "/trips" }));
    const navigate = vi.fn();
    const posted: Array<{ channel: string; data: unknown }> = [];
    const OrigBC = globalThis.BroadcastChannel;
    class FakeBroadcastChannel {
      name: string;
      constructor(name: string) {
        this.name = name;
      }
      postMessage(data: unknown) {
        posted.push({ channel: this.name, data });
      }
      close() {}
    }
    globalThis.BroadcastChannel = FakeBroadcastChannel as unknown as typeof BroadcastChannel;

    try {
      render(
        <MagicSignInLanding
          token="magic-token-1234567890"
          next="/trips"
          api={{ auth: { verifyMagicLink } } as never}
          navigate={navigate}
        />,
      );

      expect(
        screen.getByRole("heading", { level: 1, name: /Signing you in/i }),
      ).toBeInTheDocument();
      await waitFor(() => expect(navigate).toHaveBeenCalledWith("/trips"));
      expect(verifyMagicLink).toHaveBeenCalledWith({
        token: "magic-token-1234567890",
        next: "/trips",
      });
      expect(posted).toEqual([{ channel: "travelhq.auth", data: { type: "signed-in" } }]);
    } finally {
      globalThis.BroadcastChannel = OrigBC;
    }
  });

  it("shows a calm error alert when the magic link is expired or missing and preserves validated next", async () => {
    const verifyMagicLink = vi.fn(async () => {
      throw new ApiError("400", 400, "This sign-in link has expired or has already been used.");
    });

    const { unmount } = render(
      <MagicSignInLanding
        token="expired-token-123456"
        next="/trip-invite"
        api={{ auth: { verifyMagicLink } } as never}
        navigate={vi.fn()}
      />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(/expired or has already been used/i);
    expect(screen.getByRole("link", { name: "Back to sign in" })).toHaveAttribute(
      "href",
      "/trip-invite",
    );
    unmount();

    render(
      <MagicSignInLanding
        token={null}
        next="//evil.example"
        api={{ auth: { verifyMagicLink } } as never}
        navigate={vi.fn()}
      />,
    );
    expect(screen.getByRole("link", { name: "Back to sign in" })).toHaveAttribute("href", "/");
  });
});
