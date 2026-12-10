import { describe, it, expect, vi, afterEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import {
  LiveAnnouncerProvider,
  useAnnounce,
} from "../../../src/client/components/LiveAnnouncer.js";
import {
  LoadingState,
  StatusMessage,
} from "../../../src/client/components/StatusMessage.js";

function Harness() {
  const announce = useAnnounce();
  return (
    <div>
      <button type="button" onClick={() => announce("Copied address.")}>
        Polite
      </button>
      <button type="button" onClick={() => announce("Reveal failed.", "assertive")}>
        Assertive
      </button>
    </div>
  );
}

describe("LiveAnnouncer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("mounts persistent visually hidden polite and assertive live regions", () => {
    render(
      <LiveAnnouncerProvider>
        <p>content</p>
      </LiveAnnouncerProvider>,
    );

    const status = screen.getByRole("status");
    expect(status).toHaveClass("sr-only");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toHaveAttribute("aria-atomic", "true");
    expect(status).toHaveTextContent("");

    const alert = screen.getByRole("alert");
    expect(alert).toHaveClass("sr-only");
    expect(alert).toHaveAttribute("aria-live", "assertive");
    expect(alert).toHaveAttribute("aria-atomic", "true");
    expect(alert).toHaveTextContent("");
  });

  it("supports repeated identical polite announcements by clearing and re-applying on the next animation frame", () => {
    vi.useFakeTimers();
    render(
      <LiveAnnouncerProvider>
        <Harness />
      </LiveAnnouncerProvider>,
    );

    const status = screen.getByRole("status");
    const politeBtn = screen.getByRole("button", { name: "Polite" });

    fireEvent.click(politeBtn);
    expect(status).toHaveTextContent("");
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(status).toHaveTextContent("Copied address.");

    // Second identical click clears synchronously and re-populates on next frame.
    fireEvent.click(politeBtn);
    expect(status).toHaveTextContent("");
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(status).toHaveTextContent("Copied address.");
  });

  it("routes assertive announcements to the alert live region", () => {
    vi.useFakeTimers();
    render(
      <LiveAnnouncerProvider>
        <Harness />
      </LiveAnnouncerProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Assertive" }));
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Reveal failed.");
    expect(screen.getByRole("status")).toHaveTextContent("");
  });

  it("provides a safe no-op fallback when rendered outside LiveAnnouncerProvider", () => {
    render(<Harness />);
    expect(() => {
      fireEvent.click(screen.getByRole("button", { name: "Polite" }));
      fireEvent.click(screen.getByRole("button", { name: "Assertive" }));
    }).not.toThrow();
  });
});

describe("StatusMessage and LoadingState", () => {
  it("applies role='status' and muted styling by default", () => {
    render(<StatusMessage>Saved.</StatusMessage>);
    const el = screen.getByRole("status");
    expect(el.tagName).toBe("P");
    expect(el).toHaveClass("text-muted");
    expect(el).toHaveTextContent("Saved.");
  });

  it("applies role='alert' and warning styling for variant='alert'", () => {
    render(
      <StatusMessage variant="alert" as="span" title="Refused">
        Not allowed
      </StatusMessage>,
    );
    const el = screen.getByRole("alert");
    expect(el.tagName).toBe("SPAN");
    expect(el).toHaveClass("warning");
    expect(el).toHaveAttribute("title", "Refused");
    expect(el).toHaveTextContent("Not allowed");
  });

  it("renders LoadingState with role='status' and muted text", () => {
    render(<LoadingState label="Loading invite…" as="span" />);
    const el = screen.getByRole("status");
    expect(el.tagName).toBe("SPAN");
    expect(el).toHaveClass("text-muted");
    expect(el).toHaveTextContent("Loading invite…");
  });
});
