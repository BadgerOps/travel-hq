import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { AppRoutes } from "../../src/client/routes.js";
import { ChunkErrorBoundary } from "../../src/client/components/ChunkErrorBoundary.js";

// Every page under AppRoutes fetches on mount. Nothing here asserts on what
// they render — only on which one is chosen — so the network is stubbed once,
// flatly, rather than per page.
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("[]", { headers: { "content-type": "application/json" } })),
  );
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

  it("still answers an unknown path with Not found", () => {
    renderAt("/nowhere");
    expect(screen.getByText("Not found")).toBeInTheDocument();
  });

  it("routes /trip-invite to the household trip invite landing (#96)", async () => {
    render(
      <Router hook={memoryLocation({ path: "/trip-invite" }).hook}>
        <AppRoutes tripInviteToken={null} />
      </Router>,
    );
    expect(await screen.findByText("Trip invite link incomplete")).toBeInTheDocument();
    expect(screen.queryByText("Not found")).toBeNull();
  });

  it("shows a reload prompt when a lazy chunk fails to load and resets on route change", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const onReload = vi.fn();
    function Boom(): never {
      throw new Error("Failed to fetch dynamically imported module");
    }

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
});
