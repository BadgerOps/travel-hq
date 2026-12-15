import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { AppRoutes } from "../../src/client/routes.js";
import { Shell } from "../../src/client/components/Shell.js";
import {
  ChunkErrorBoundary,
  RetryableChunk,
} from "../../src/client/components/ChunkErrorBoundary.js";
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

function Boom(): never {
  throw new Error("Failed to fetch dynamically imported module");
}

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

  it("routes /me and /audit rather than falling through to Not found", async () => {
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
    expect(
      await screen.findByRole("heading", { name: "Activity" }, { timeout: 5000 }),
    ).toBeInTheDocument();
  });

  it("still answers an unknown path with a Not found card and a link back to Today", () => {
    renderAt("/nowhere");
    expect(screen.getByRole("heading", { level: 1, name: "Not found" })).toBeInTheDocument();
    expect(screen.getByText(/does not exist/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Back to Today/i })).toHaveAttribute("href", "/");
  });

  it("routes /trip-invite to the household trip invite landing (#96)", async () => {
    render(
      <Router hook={memoryLocation({ path: "/trip-invite" }).hook}>
        <AppRoutes tripInviteToken={null} />
      </Router>,
    );
    expect(await screen.findByText("You're signed in")).toBeInTheDocument();
    expect(screen.queryByText("Not found")).toBeNull();
  });

  it("updates document.title and renders an h1 across all static routes", async () => {
    vi.spyOn(api.trips, "list").mockResolvedValue([]);
    vi.spyOn(api.trips, "summaries").mockResolvedValue({ trips: [], bookingsByTrip: {} });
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
      await waitFor(
        () => {
          expect(document.title).toBe(expectedTitle);
        },
        { timeout: 5000 },
      );
      await waitFor(
        () => {
          expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
        },
        { timeout: 5000 },
      );
      unmount();
    }
  }, 20000);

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
    await waitFor(
      () => {
        expect(document.title).toBe("Tokyo · Travel HQ");
      },
      { timeout: 5000 },
    );
    expect(screen.getByRole("heading", { level: 1, name: "Tokyo" })).toBeInTheDocument();
  });

  it("renders a single main landmark with no nested main on /trip-invite inside Shell", async () => {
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
      await screen.findByRole("heading", { level: 1, name: "You're signed in" }, { timeout: 5000 }),
    ).toBeInTheDocument();
  });

  it("shows a reload prompt when a lazy chunk fails to load and resets on route change", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const onReload = vi.fn();

    try {
      const { rerender } = render(
        <ChunkErrorBoundary resetKey="/broken" onReload={onReload}>
          <Boom />
        </ChunkErrorBoundary>,
      );

      expect(screen.getByRole("alert")).toHaveTextContent(/couldn't load/i);
      await userEvent.click(screen.getByRole("button", { name: "Reload" }));
      expect(onReload).toHaveBeenCalledTimes(1);

      rerender(
        <ChunkErrorBoundary resetKey="/recovered" onReload={onReload}>
          <p>Recovered view</p>
        </ChunkErrorBoundary>,
      );
      expect(screen.getByText("Recovered view")).toBeInTheDocument();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("retries a failed lazy import in place via RetryableChunk without losing in-memory props", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const load = vi
      .fn<() => Promise<{ default: (props: { token: string }) => React.JSX.Element }>>()
      .mockRejectedValueOnce(new Error("Chunk network error"))
      .mockResolvedValueOnce({
        default: ({ token }) => <p>Signed in with {token}</p>,
      });

    try {
      render(
        <RetryableChunk
          load={load}
          render={(Landing) => <Landing token="one-time-secret-token" />}
        />,
      );

      expect(await screen.findByRole("alert")).toHaveTextContent(/couldn't load/i);
      await userEvent.click(screen.getByRole("button", { name: "Try again" }));

      expect(await screen.findByText("Signed in with one-time-secret-token")).toBeInTheDocument();
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("supports dismissing a modal ChunkErrorBoundary via Close button and Escape", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const onDismiss = vi.fn();

    try {
      render(
        <ChunkErrorBoundary modal onDismiss={onDismiss}>
          <Boom />
        </ChunkErrorBoundary>,
      );

      expect(screen.getByRole("alert")).toHaveTextContent(/couldn't load/i);
      await userEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(onDismiss).toHaveBeenCalledTimes(1);

      await userEvent.keyboard("{Escape}");
      expect(onDismiss).toHaveBeenCalledTimes(2);
    } finally {
      consoleError.mockRestore();
    }
  });
});
