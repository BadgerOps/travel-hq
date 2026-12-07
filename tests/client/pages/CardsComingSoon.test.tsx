import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { AppRoutes } from "../../../src/client/routes.js";

describe("Cards & Points Optimizer Coming Soon route", () => {
  it("renders the Coming Soon page at /cards with a link back to Trips", () => {
    const { hook } = memoryLocation({ path: "/cards" });
    render(
      <Router hook={hook}>
        <AppRoutes />
      </Router>,
    );

    expect(screen.getByText("Coming soon")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Cards & Points Optimizer" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /Back to Trips/ }),
    ).toHaveAttribute("href", "/trips");
    expect(screen.getByText("Credit card perks & expiring credits")).toBeInTheDocument();
    expect(screen.getByText("Points, miles & cents-per-point math")).toBeInTheDocument();
  });
});
