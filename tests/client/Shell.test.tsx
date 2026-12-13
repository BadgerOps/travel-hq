import { afterEach, describe, it, expect, vi } from "vitest";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { Shell } from "../../src/client/components/Shell.js";
import {
  markOffline,
  markOnline,
  recordSyncedAt,
  resetConnectivityForTests,
} from "../../src/client/lib/connectivity.js";
import { offlineCache } from "../../src/client/lib/offlineCache.js";

afterEach(() => {
  vi.restoreAllMocks();
  resetConnectivityForTests(true, null);
});

function renderAt(path: string, identity?: { email: string; role: string }) {
  const { hook } = memoryLocation({ path });
  return render(
    <Router hook={hook}>
      <Shell identity={identity as never}>
        <p>page content</p>
      </Shell>
    </Router>,
  );
}

describe("Shell", () => {
  it("renders the brand and the primary nav links", () => {
    renderAt("/");
    expect(screen.getByText("Travel HQ")).toBeInTheDocument();
    const nav = within(screen.getByRole("navigation", { name: "Primary" }));
    for (const label of ["Today", "Trips", "Checklist", "You", "Settings"]) {
      expect(nav.getByRole("link", { name: label })).toBeInTheDocument();
    }
    expect(nav.getByRole("link", { name: /Cards/ })).toHaveAttribute("href", "/cards");
    // The roster moved into Settings; nothing may still point at /people.
    expect(nav.queryByRole("link", { name: "People" })).not.toBeInTheDocument();
  });

  it("renders the mobile tab bar links", () => {
    renderAt("/");
    const tabs = within(screen.getByRole("navigation", { name: "Tabs" }));
    for (const label of ["Today", "Trips", "Import", "Checklist", "You"]) {
      expect(tabs.getByRole("link", { name: label })).toBeInTheDocument();
    }
    expect(tabs.queryByRole("link", { name: "People" })).not.toBeInTheDocument();
  });

  it("points You at /me in both navs", () => {
    renderAt("/me");
    const nav = within(screen.getByRole("navigation", { name: "Primary" }));
    expect(nav.getByRole("link", { name: "You" })).toHaveAttribute("href", "/me");
    expect(nav.getByRole("link", { name: "You" })).toHaveAttribute("aria-current", "page");
    const tabs = within(screen.getByRole("navigation", { name: "Tabs" }));
    expect(tabs.getByRole("link", { name: "You" })).toHaveAttribute("href", "/me");
  });

  it("marks the current route as the active page", () => {
    renderAt("/trips");
    const nav = within(screen.getByRole("navigation", { name: "Primary" }));
    expect(nav.getByRole("link", { name: "Trips" })).toHaveAttribute("aria-current", "page");
    expect(nav.getByRole("link", { name: "Today" })).not.toHaveAttribute("aria-current");
  });

  it("keeps the Trips tab lit on a trip-detail route (prefix match)", () => {
    renderAt("/trips/abc123");
    const tabs = within(screen.getByRole("navigation", { name: "Tabs" }));
    expect(tabs.getByRole("link", { name: "Trips" })).toHaveAttribute("aria-current", "page");
    expect(tabs.getByRole("link", { name: "Today" })).not.toHaveAttribute("aria-current");
    // The top nav matches exactly, so it goes dark on detail routes.
    const nav = within(screen.getByRole("navigation", { name: "Primary" }));
    expect(nav.getByRole("link", { name: "Trips" })).not.toHaveAttribute("aria-current");
  });

  it("renders Cards with a Coming Soon badge while the optimizer is staged", () => {
    renderAt("/cards");
    const link = screen.getByRole("link", { name: /Cards/ });
    expect(link).toHaveAttribute("aria-current", "page");
    expect(link).toHaveAttribute("href", "/cards");
    expect(within(link).getByText("Soon")).toBeInTheDocument();
  });

  it("renders its children", () => {
    renderAt("/");
    expect(screen.getByText("page content")).toBeInTheDocument();
  });

  it("shows a user avatar chip once the identity is known, and nothing before", () => {
    const { unmount } = renderAt("/");
    expect(screen.queryByTitle(/badger@example.com/)).not.toBeInTheDocument();
    unmount();

    renderAt("/", { email: "badger@example.com", role: "owner" });
    expect(screen.getByTitle("badger@example.com")).toHaveTextContent("B");
  });

  it("opens the avatar menu with the account email, profile, activity and Settings/Cards links", async () => {
    const user = userEvent.setup();
    renderAt("/", { email: "badger@example.com", role: "owner" });

    const button = screen.getByRole("button", { name: "Account menu" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("nav-user-menu")).not.toBeInTheDocument();

    await user.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    const menu = within(screen.getByTestId("nav-user-menu"));
    expect(menu.getByText("badger@example.com")).toBeInTheDocument();
    expect(menu.getByRole("link", { name: "Your profile" })).toHaveAttribute("href", "/me");
    expect(menu.getByRole("link", { name: "Settings" })).toBeInTheDocument();
    const cardsLink = menu.getByRole("link", { name: /Cards/ });
    expect(cardsLink).toHaveAttribute("href", "/cards");
    expect(within(cardsLink).getByText("Soon")).toBeInTheDocument();
    expect(menu.getByRole("link", { name: "Activity" })).toHaveAttribute("href", "/audit");
  });

  it("hides household-wide navigation from an invite-only account", async () => {
    renderAt("/", { email: "guest@example.com", role: "viewer" });
    const nav = within(screen.getByRole("navigation", { name: "Primary" }));
    expect(nav.getByRole("link", { name: "Trips" })).toBeInTheDocument();
    for (const label of ["People", "Cards", "Settings", "Import"]) {
      expect(nav.queryByRole("link", { name: label })).not.toBeInTheDocument();
    }
    const tabs = within(screen.getByRole("navigation", { name: "Tabs" }));
    expect(tabs.queryByRole("link", { name: "People" })).not.toBeInTheDocument();
    expect(tabs.queryByRole("link", { name: "Import" })).not.toBeInTheDocument();
  });

  /* The regression this pins: /me is the one page built FOR a viewer — their
     own details, documents and notification settings. Marking it householdWide
     alongside Cards and Settings would have filtered it out of every navigation
     a viewer has, leaving them no way in at all. */
  it("still lets an invite-only account reach their own profile and the activity log", async () => {
    renderAt("/", { email: "guest@example.com", role: "viewer" });

    const nav = within(screen.getByRole("navigation", { name: "Primary" }));
    expect(nav.getByRole("link", { name: "You" })).toHaveAttribute("href", "/me");
    const tabs = within(screen.getByRole("navigation", { name: "Tabs" }));
    expect(tabs.getByRole("link", { name: "You" })).toHaveAttribute("href", "/me");

    await userEvent.click(screen.getByRole("button", { name: "Account menu" }));
    const menu = within(screen.getByTestId("nav-user-menu"));
    expect(menu.getByText("guest@example.com")).toBeInTheDocument();
    expect(menu.getByRole("link", { name: "Your profile" })).toHaveAttribute("href", "/me");
    // Open to every role: the server returns only the entries a viewer is the
    // actor or subject of, so "what happened to my record" stays answerable.
    expect(menu.getByRole("link", { name: "Activity" })).toHaveAttribute("href", "/audit");
    expect(menu.queryByRole("link", { name: "Settings" })).not.toBeInTheDocument();
    expect(menu.queryByRole("link", { name: "Cards" })).not.toBeInTheDocument();
  });

  it("closes the avatar menu on Escape and returns focus to the button", async () => {
    const user = userEvent.setup();
    renderAt("/", { email: "badger@example.com", role: "owner" });

    const button = screen.getByRole("button", { name: "Account menu" });
    await user.click(button);
    expect(screen.getByTestId("nav-user-menu")).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("nav-user-menu")).not.toBeInTheDocument();
    expect(button).toHaveFocus();
  });

  it("closes the avatar menu when a menu link navigates", async () => {
    const user = userEvent.setup();
    renderAt("/", { email: "badger@example.com", role: "owner" });

    await user.click(screen.getByRole("button", { name: "Account menu" }));
    await user.click(
      within(screen.getByTestId("nav-user-menu")).getByRole("link", { name: "Settings" }),
    );
    expect(screen.queryByTestId("nav-user-menu")).not.toBeInTheDocument();
  });

  it("mounts persistent visually hidden polite and assertive live regions", () => {
    renderAt("/");
    const status = screen.getByRole("status");
    expect(status).toHaveClass("sr-only");
    expect(status).toHaveAttribute("aria-live", "polite");

    const alert = screen.getByRole("alert");
    expect(alert).toHaveClass("sr-only");
    expect(alert).toHaveAttribute("aria-live", "assertive");
  });

  it("exposes a skip link as the first focusable element that moves focus to #main-content", async () => {
    const user = userEvent.setup();
    renderAt("/", { email: "badger@example.com", role: "owner" });

    await user.tab();
    const skipLink = screen.getByRole("link", { name: "Skip to main content" });
    expect(skipLink).toHaveAttribute("href", "#main-content");
    expect(skipLink).toHaveFocus();

    const main = screen.getByRole("main");
    expect(main).toHaveAttribute("id", "main-content");
    expect(main).toHaveAttribute("tabindex", "-1");

    await user.click(skipLink);
    expect(main).toHaveFocus();
  });

  it("wraps the top bar in a banner landmark and keeps utility controls outside Primary nav", () => {
    renderAt("/", { email: "badger@example.com", role: "owner" });

    const banner = screen.getByRole("banner");
    const nav = within(banner).getByRole("navigation", { name: "Primary" });

    expect(within(banner).getByRole("link", { name: "Travel HQ" })).toBeInTheDocument();
    expect(
      within(banner).getByRole("button", { name: /Switch to (light|dark) mode/ }),
    ).toBeInTheDocument();
    expect(within(banner).getByRole("button", { name: "Account menu" })).toBeInTheDocument();

    expect(within(nav).queryByRole("link", { name: "Travel HQ" })).not.toBeInTheDocument();
    expect(
      within(nav).queryByRole("button", { name: /Switch to (light|dark) mode/ }),
    ).not.toBeInTheDocument();
    expect(within(nav).queryByRole("button", { name: "Account menu" })).not.toBeInTheDocument();
  });

  it("renders a dedicated mobile Settings top-bar link for owners and admins and hides it for viewers", () => {
    const { unmount } = renderAt("/", { email: "badger@example.com", role: "owner" });
    const banner = screen.getByRole("banner");
    const mobileSettings = banner.querySelector("a.mobile-settings-btn");
    expect(mobileSettings).not.toBeNull();
    expect(mobileSettings).toHaveAttribute("href", "/settings");
    expect(mobileSettings).toHaveAttribute("aria-label", "Settings");
    unmount();

    renderAt("/", { email: "guest@example.com", role: "viewer" });
    const viewerBanner = screen.getByRole("banner");
    expect(viewerBanner.querySelector("a.mobile-settings-btn")).toBeNull();
  });

  it("shows the offline banner with last-synced time when offline and hides it online", () => {
    renderAt("/");
    expect(screen.queryByTestId("offline-banner")).not.toBeInTheDocument();

    act(() => {
      recordSyncedAt(Date.now() - 12 * 60_000);
      markOffline();
    });

    const banner = screen.getByTestId("offline-banner");
    expect(banner).toHaveAttribute("role", "status");
    expect(banner).toHaveTextContent(/You are offline · Showing saved trips \(synced 12m ago\)/i);

    act(() => {
      markOnline();
    });
    expect(screen.queryByTestId("offline-banner")).not.toBeInTheDocument();
  });

  it("purges IndexedDB offline cache when signing out", async () => {
    const user = userEvent.setup();
    const clearSpy = vi.spyOn(offlineCache, "clearAll").mockResolvedValue(undefined);
    const logout = vi.fn().mockResolvedValue(undefined);
    const { hook } = memoryLocation({ path: "/" });

    render(
      <Router hook={hook}>
        <Shell
          identity={{ email: "badger@example.com", role: "owner", authMode: "google" }}
          api={{ auth: { logout, startInvite: vi.fn() } }}
        >
          <p>page content</p>
        </Shell>
      </Router>,
    );

    await user.click(screen.getByRole("button", { name: "Account menu" }));
    await user.click(screen.getByRole("button", { name: "Sign out" }));

    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(logout).toHaveBeenCalledTimes(1);
  });
});
