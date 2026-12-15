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

  it("preserves safe query strings and fragments on relative next paths", () => {
    const replaceState = vi.fn();
    const loc = {
      pathname: MAGIC_SIGNIN_PATH,
      search: "?next=%2Ftrips%2Fabc%3Ftab%3Dflights%23day1",
      hash: "#tok",
    } as Location;
    const hist = { state: null, replaceState } as unknown as History;

    expect(takeMagicSignInToken(loc, hist)).toEqual({
      token: "tok",
      next: "/trips/abc?tab=flights#day1",
    });
  });

  it("rejects open-redirect and unsafe next values in takeMagicSignInToken and Back to sign in href", () => {
    const APP_ORIGIN = "https://app.thetravelhq.app";
    const unsafeSearches = [
      "?next=//evil.example",
      "?next=/%5Cexample.com",
      "?next=/%09/example.com",
      "?next=/%0a/example.com",
      "?next=/auth/logout",
      "?next=/invite/abc",
      `?next=/${"a".repeat(512)}`,
    ];

    for (const search of unsafeSearches) {
      const replaceState = vi.fn();
      const hist = { state: null, replaceState } as unknown as History;
      const taken = takeMagicSignInToken(
        { pathname: MAGIC_SIGNIN_PATH, search, hash: "#tok" } as Location,
        hist,
      );
      expect(taken).toEqual({ token: "tok", next: "/" });

      const takenMissingToken = takeMagicSignInToken(
        { pathname: MAGIC_SIGNIN_PATH, search, hash: "" } as Location,
        hist,
      );
      const { unmount } = render(
        <MagicSignInLanding
          token={takenMissingToken.token}
          next={takenMissingToken.next}
          navigate={vi.fn()}
        />,
      );
      const link = screen.getByRole("link", { name: "Back to sign in" });
      expect(link).toHaveAttribute("href", "/");
      const href = link.getAttribute("href") ?? "/";
      expect(new URL(href, APP_ORIGIN).origin).toBe(APP_ORIGIN);
      unmount();
    }

    for (const unsafeProp of [
      "//evil.example",
      "/\\example.com",
      "/\t/example.com",
      "/\n/example.com",
      "/auth/logout",
      "/invite/abc",
      `/${"a".repeat(512)}`,
    ]) {
      const { unmount } = render(
        <MagicSignInLanding token={null} next={unsafeProp} navigate={vi.fn()} />,
      );
      const link = screen.getByRole("link", { name: "Back to sign in" });
      expect(link).toHaveAttribute("href", "/");
      const href = link.getAttribute("href") ?? "/";
      expect(new URL(href, APP_ORIGIN).origin).toBe(APP_ORIGIN);
      unmount();
    }
  });

  it("exchanges the token automatically and navigates to the server's next path", async () => {
    const verifyMagicLink = vi.fn(async () => ({ ok: true as const, next: "/trips" }));
    const navigate = vi.fn();

    render(
      <MagicSignInLanding
        token="magic-token-1234567890"
        next="/trips"
        api={{ auth: { verifyMagicLink } } as never}
        navigate={navigate}
      />,
    );

    expect(screen.getByRole("heading", { level: 1, name: /Signing you in/i })).toBeInTheDocument();
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/trips"));
    expect(verifyMagicLink).toHaveBeenCalledWith({
      token: "magic-token-1234567890",
      next: "/trips",
    });
  });

  it("shows a calm error alert when the magic link is expired or missing", async () => {
    const verifyMagicLink = vi.fn(async () => {
      throw new ApiError("400", 400, "This sign-in link has expired or has already been used.");
    });

    render(
      <MagicSignInLanding
        token="expired-token-123456"
        api={{ auth: { verifyMagicLink } } as never}
        navigate={vi.fn()}
      />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(/expired or has already been used/i);
    expect(screen.getByRole("link", { name: "Back to sign in" })).toHaveAttribute("href", "/");
  });

  it("broadcasts a same-origin signed-in event on verification", async () => {
    const posted: unknown[] = [];
    const origBC = globalThis.BroadcastChannel;
    class FakeBroadcastChannel {
      constructor(readonly name: string) {}
      postMessage(msg: unknown) {
        posted.push({ channel: this.name, msg });
      }
      close() {}
    }
    Object.defineProperty(globalThis, "BroadcastChannel", {
      configurable: true,
      value: FakeBroadcastChannel,
    });
    try {
      const verifyMagicLink = vi.fn(async () => ({ ok: true as const, next: "/trip-invite" }));
      const navigate = vi.fn();
      render(
        <MagicSignInLanding
          token="magic-token-1234567890"
          next="/trip-invite"
          api={{ auth: { verifyMagicLink } } as never}
          navigate={navigate}
        />,
      );
      await waitFor(() => expect(navigate).toHaveBeenCalledWith("/trip-invite"));
      expect(posted).toEqual([
        { channel: "travelhq.auth", msg: { type: "signed-in", next: "/trip-invite" } },
      ]);
    } finally {
      Object.defineProperty(globalThis, "BroadcastChannel", {
        configurable: true,
        value: origBC,
      });
    }
  });

  it("preserves a validated next path on the error-state Back to sign in link", async () => {
    const verifyMagicLink = vi.fn(async () => {
      throw new ApiError("400", 400, "This sign-in link has expired or has already been used.");
    });

    render(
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
  });
});
