import { describe, it, expect } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import {
  TripCoverPhoto,
  defaultCoverForTrip,
} from "../../../src/client/components/TripCoverPhoto.js";

/**
 * The cover art is the trip page's largest element, so what it does when the
 * photo does not arrive is the difference between "this trip has a nice scenic
 * header" and "this page is broken".
 */
describe("TripCoverPhoto", () => {
  it("renders the uploaded photo when the trip has one", () => {
    const { container } = render(
      <TripCoverPhoto photoUrl="/api/trips/t1/photo?v=1" tripId="t1" />,
    );
    expect(container.querySelector("img.cover-img")).toHaveAttribute(
      "src",
      "/api/trips/t1/photo?v=1",
    );
    expect(container.querySelector("img.cover-preset")).toBeNull();
    expect(container.querySelector("svg.cover-fallback")).toBeNull();
  });

  it("renders a built-in scenic cover matched to the destination when no photo is set", () => {
    const { container } = render(
      <TripCoverPhoto
        photoUrl={null}
        tripId="t1"
        destination="Wailea, Maui, HI"
        title="Maui Family Reunion"
      />,
    );
    const img = container.querySelector("img.cover-preset");
    expect(img).toBeInTheDocument();
    expect(img).toHaveAttribute("src", "/covers/tropical-coast.webp");
    expect(img).toHaveAttribute("data-cover-preset", "tropical-coast");
  });

  it("matches different destinations to appropriate scenic covers", () => {
    expect(defaultCoverForTrip("t1", "Banff, Alberta").id).toBe("alpine-mountains");
    expect(defaultCoverForTrip("t2", "Lisbon, Portugal").id).toBe("city-skyline");
    expect(defaultCoverForTrip("t3", "Moab, Utah").id).toBe("desert-canyon");
    expect(defaultCoverForTrip("t4", "Guerneville, CA", "Mary & Winter Wedding").id).toBe(
      "countryside-vineyard",
    );
    expect(defaultCoverForTrip("t5", "Bend, Oregon").id).toBe("forest-lake");
  });

  it("swaps an uploaded photo that fails to load for a built-in scenic cover, then gradient SVG if that fails too", () => {
    const { container } = render(
      <TripCoverPhoto photoUrl="/api/trips/t1/photo?v=1" tripId="t1" destination="Maui" />,
    );
    fireEvent.error(container.querySelector("img.cover-img")!);
    const preset = container.querySelector("img.cover-preset");
    expect(preset).toBeInTheDocument();
    expect(preset).toHaveAttribute("src", "/covers/tropical-coast.webp");

    fireEvent.error(preset!);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("svg.cover-fallback")).toBeInTheDocument();
  });

  it("gives a re-uploaded photo a fresh attempt rather than inheriting the old failure", () => {
    const { container, rerender } = render(
      <TripCoverPhoto photoUrl="/api/trips/t1/photo?v=1" tripId="t1" />,
    );
    fireEvent.error(container.querySelector("img.cover-img")!);
    expect(container.querySelector("img.cover-preset")).toBeInTheDocument();

    // A re-upload changes the ?v= cache-buster; that is a different URL and
    // deserves its own attempt.
    rerender(<TripCoverPhoto photoUrl="/api/trips/t1/photo?v=2" tripId="t1" />);
    expect(container.querySelector("img.cover-img")).toHaveAttribute(
      "src",
      "/api/trips/t1/photo?v=2",
    );
  });

  it("picks a deterministic built-in cover per trip id when no keyword matches", () => {
    const a = defaultCoverForTrip("trip-alpha");
    const b = defaultCoverForTrip("trip-alpha");
    expect(a.id).toBe(b.id);
    expect(a.src).toMatch(/^\/covers\/.+\.webp$/);
  });
});
