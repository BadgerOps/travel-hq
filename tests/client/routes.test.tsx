import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { AppRoutes } from "../../src/client/routes.js";
import { Shell } from "../../src/client/components/Shell.js";
import { api } from "../../src/client/api/client.js";

// Every page under AppRoutes fetches on mount. Nothing here asserts on what
// they render — only on which one is chosen — so the network is stubbed once,
// flatly, rather than per page.
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("[]", { headers: { "content-type": "application/json" } })),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

function renderAt(path: string) {
  const { hook, history } = memoryLocation({ path, record: true });
  render(
    <Router hook={hook}>
      <AppRoutes />
    </Router>,
  );
  return history;
}

describe("routes", () => {
  it("redirects /people to the members section of Settings", () => {
    const history = renderAt("/people");
    // The roster moved into Settings, and the hash lands on it rather than the
    // top of a long page.
    expect(history.at(-1)).toBe("/settings#members");
    // Replaced, not pushed: back should return where they came from rather
    // than bouncing off the redirect again.
    expect(history).toHaveLength(1);
    // What is NOT asserted here, and why: whether Settings then renders.
    // `memoryLocation` keeps the whole string it was navigated to, so it
    // reports "/settings#members" as the path and no route matches it. The
    // browser hook reads `location.pathname`, which never contains the hash —
    // see wouter's use-browser-location — so in the app the hash is carried by
    // the URL and the match is against "/settings". Asserting the render here
    // would be asserting the test double's behaviour, not the app's.
  });

  it("routes /me and /audit rather than falling through to Not found", () => {
    const { unmount } = render(
      <Router hook={memoryLocation({ path: "/me" }).hook}>
        <AppRoutes />
      </Router>,
    );
    expect(screen.queryByText("Not found")).not.toBeInTheDocument();
    unmount();

    render(
      <Router hook={memoryLocation({ path: "/audit" }).hook}>
        <AppRoutes />
      </Router>,
    );
    expect(screen.getByRole("heading", { name: "Activity" })).toBeInTheDocument();
  });

  it("still answers an unknown path with Not found", () => {
    renderAt("/nowhere");
    expect(screen.getByText("Not found")).toBeInTheDocument();
  });

  it("routes /trip-invite to the household trip invite landing (#96)", () => {
    render(
      <Router hook={memoryLocation({ path: "/trip-invite" }).hook}>
        <AppRoutes tripInviteToken={null} />
      </Router>,
    );
    expect(screen.getByText("Trip invite link incomplete")).toBeInTheDocument();
    expect(screen.queryByText("Not found")).toBeNull();
  });

  it("updates document.title and renders an h1 across all static routes", async () => {
    vi.spyOn(api.trips, "list").mockResolvedValue([]);
    vi.spyOn(api.people, "list").mockResolvedValue([]);
    vi.spyOn(api.checklist, "list").mockResolvedValue([]);

    const cases: Array<[string, string]> = [
      ["/", "Today · Travel HQ"],
      ["/trips", "Trips · Travel HQ"],
      ["/checklist", "Checklist · Travel HQ"],
      ["/me", "You · Travel HQ"],
      ["/audit", "Activity · Travel HQ"],
      ["/cards", "Cards · Travel HQ"],
      ["/import", "Import · Travel HQ"],
      ["/extractions", "Email extractions · Travel HQ"],
      ["/settings", "Settings · Travel HQ"],
      ["/trip-invite", "Trip invite · Travel HQ"],
      ["/nowhere", "Not found · Travel HQ"],
    ];

    for (const [path, expectedTitle] of cases) {
      const { unmount } = render(
        <Router hook={memoryLocation({ path }).hook}>
          <AppRoutes tripInviteToken={null} />
        </Router>,
      );
      await waitFor(() => {
        expect(document.title).toBe(expectedTitle);
      });
      await waitFor(() => {
        expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
      });
      unmount();
    }
  });

  it("updates document.title to the trip title on /trips/:id once loaded", async () => {
    vi.spyOn(api.trips, "get").mockResolvedValue({
      id: "tokyo-1",
      title: "Tokyo",
      destination: "Tokyo, Japan",
      startsOn: "2026-10-01",
      endsOn: "2026-10-10",
      status: "planning",
      photoUrl: null,
      notes: null,
    });
    vi.spyOn(api.people, "list").mockResolvedValue([]);
    vi.spyOn(api.trips, "travelers").mockResolvedValue([]);
    vi.spyOn(api.trips, "bookings").mockResolvedValue([]);

    renderAt("/trips/tokyo-1");
    await waitFor(() => {
      expect(document.title).toBe("Tokyo · Travel HQ");
    });
    expect(screen.getByRole("heading", { level: 1, name: "Tokyo" })).toBeInTheDocument();
  });

  it("renders a single main landmark with no nested main on /trip-invite inside Shell", () => {
    render(
      <Router hook={memoryLocation({ path: "/trip-invite" }).hook}>
        <Shell>
          <AppRoutes tripInviteToken={null} />
        </Shell>
      </Router>,
    );
    const mains = screen.getAllByRole("main");
    expect(mains).toHaveLength(1);
    expect(mains[0]).toHaveAttribute("id", "main-content");
    expect(
      screen.getByRole("heading", { level: 1, name: "Trip invite link incomplete" }),
    ).toBeInTheDocument();
  });
});
