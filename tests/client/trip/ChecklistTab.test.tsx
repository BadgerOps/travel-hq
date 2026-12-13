import { describe, it, expect, vi } from "vitest";
import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChecklistTab } from "../../../src/client/trip/ChecklistTab.js";
import { IdentityProvider } from "../../../src/client/api/identity.js";
import type { Identity } from "../../../src/client/api/types.js";

const PEOPLE = [{ id: "p1", displayName: "Badger" }];

function item(over: Record<string, unknown> = {}) {
  return {
    id: "c1",
    tripId: "t1",
    personId: null,
    label: "Pack passports",
    dueOn: null,
    doneAt: null,
    ...over,
  };
}

function asRole(role: Identity["role"], ui: ReactNode) {
  const me = async () => ({
    userId: "u1",
    email: "badger@example.com",
    householdId: "hh-a",
    role,
  });
  return render(<IdentityProvider api={{ me } as never}>{ui}</IdentityProvider>);
}

function renderTab(api: Record<string, unknown>, role: Identity["role"] = "owner") {
  return asRole(role, <ChecklistTab tripId="t1" people={PEOPLE as never} api={api as never} />);
}

describe("ChecklistTab", () => {
  it("renders items for the trip", async () => {
    const api = { checklist: { list: vi.fn(async () => [item()]), setDone: vi.fn() } };
    renderTab(api);
    expect(await screen.findByText("Pack passports")).toBeInTheDocument();
  });

  // The client-side filter: /api/checklist is a cross-trip endpoint
  // (ChecklistRepo.listAll), so the tab must only show items for its own trip.
  it("filters the cross-trip checklist list down to this trip", async () => {
    const api = {
      checklist: {
        list: vi.fn(async () => [
          item({ id: "c1", tripId: "t1", label: "Pack passports" }),
          item({ id: "c2", tripId: "t2", label: "Other trip's item" }),
        ]),
        setDone: vi.fn(),
      },
    };
    renderTab(api);
    expect(await screen.findByText("Pack passports")).toBeInTheDocument();
    expect(screen.queryByText("Other trip's item")).not.toBeInTheDocument();
  });

  it("reports a failed load rather than spinning forever", async () => {
    const api = {
      checklist: {
        list: vi.fn(async () => {
          throw new Error("500");
        }),
        setDone: vi.fn(),
      },
    };
    renderTab(api);
    expect(await screen.findByRole("alert")).toHaveTextContent(/couldn't load|could not load/i);
  });

  it("renders an empty state with no items", async () => {
    const api = { checklist: { list: vi.fn(async () => []), setDone: vi.fn() } };
    renderTab(api);
    expect(await screen.findByText(/no checklist items/i)).toBeInTheDocument();
  });

  it("toggles an item done on click", async () => {
    const api = {
      checklist: { list: vi.fn(async () => [item()]), setDone: vi.fn(async () => undefined) },
    };
    renderTab(api);
    const row = await screen.findByRole("button", { name: /Pack passports/ });
    await userEvent.click(row);
    expect(api.checklist.setDone).toHaveBeenCalledWith("c1", true);
  });

  // Finding 1: the bug this whole suite exists to guard against. A rejected
  // *write* used to set the same `failed` flag the *load* path uses, which
  // unmounted the entire list and left the tab reading "Couldn't load this
  // trip's checklist" -- a lie, since nothing failed to load, and a
  // guaranteed path for the viewer role (assuming a stale client-side
  // permission check, or a race with a role change) before the viewer-only
  // static rendering below existed at all.
  describe("Finding 1: a rejected write does not unmount the list", () => {
    it("keeps the list on screen after a write fails", async () => {
      const api = {
        checklist: {
          list: vi.fn(async () => [item(), item({ id: "c2", label: "Confirm hotel" })]),
          setDone: vi.fn(async () => {
            throw new Error("403");
          }),
        },
      };
      renderTab(api);
      const row = await screen.findByRole("button", { name: /Pack passports/ });
      await userEvent.click(row);

      // Both items are still on screen -- the failure of one write did not
      // take down the list.
      expect(await screen.findByRole("alert")).toBeInTheDocument();
      expect(screen.getByText("Pack passports")).toBeInTheDocument();
      expect(screen.getByText("Confirm hotel")).toBeInTheDocument();
    });

    it("reports the failure as a write problem, not a load problem", async () => {
      const api = {
        checklist: {
          list: vi.fn(async () => [item()]),
          setDone: vi.fn(async () => {
            throw new Error("403");
          }),
        },
      };
      renderTab(api);
      const row = await screen.findByRole("button", { name: /Pack passports/ });
      await userEvent.click(row);

      const alert = await screen.findByRole("alert");
      expect(alert).not.toHaveTextContent(/couldn't load|could not load/i);
    });

    it("does not optimistically mark the item done when the write is rejected", async () => {
      const api = {
        checklist: {
          list: vi.fn(async () => [item()]),
          setDone: vi.fn(async () => {
            throw new Error("403");
          }),
        },
      };
      renderTab(api);
      const row = await screen.findByRole("button", { name: /Pack passports/ });
      await userEvent.click(row);
      await screen.findByRole("alert");

      // Still rendered as not-done: no line-through style flag flipped.
      expect(screen.getByRole("button", { name: /Pack passports/ })).not.toHaveStyle({
        textDecoration: "line-through",
      });
    });
  });

  // The viewer role: ChecklistRepo.setDone goes through requireWrite(), so a
  // viewer's toggle is a guaranteed 403. Rendering a clickable affordance for
  // that would repeat exactly the mistake useCanReveal/MaskedValue exists to
  // avoid on the reveal side.
  describe("viewer role renders items as static, non-interactive text", () => {
    it("does not render items as buttons for a viewer", async () => {
      const api = { checklist: { list: vi.fn(async () => [item()]), setDone: vi.fn() } };
      renderTab(api, "viewer");
      await vi.waitFor(() => {
        expect(screen.getByText("Pack passports")).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: /Pack passports/ })).not.toBeInTheDocument();
      });
    });

    it("still renders items as buttons for an owner", async () => {
      const api = { checklist: { list: vi.fn(async () => [item()]), setDone: vi.fn() } };
      renderTab(api, "owner");
      expect(await screen.findByRole("button", { name: /Pack passports/ })).toBeInTheDocument();
    });

    it("hides add, template, edit, and delete controls for a viewer", async () => {
      const api = { checklist: { list: vi.fn(async () => [item()]), setDone: vi.fn() } };
      renderTab(api, "viewer");
      await screen.findByText("Pack passports");
      expect(screen.queryByRole("button", { name: /add task/i })).not.toBeInTheDocument();
      expect(screen.queryByLabelText(/add packing template/i)).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Edit task" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Delete task" })).not.toBeInTheDocument();
    });
  });

  describe("inline task CRUD, packing templates, and shared trips", () => {
    it("creates a task inline from the Add task dialog", async () => {
      const api = {
        checklist: {
          list: vi.fn(async () => []),
          create: vi.fn(async (input: Record<string, unknown>) =>
            item({
              id: "c-new",
              label: input.label,
              personId: input.personId ?? null,
              dueOn: input.dueOn ?? null,
            }),
          ),
          setDone: vi.fn(),
        },
      };
      renderTab(api);
      await screen.findByText(/no checklist items/i);

      await userEvent.click(screen.getByRole("button", { name: /add task/i }));
      await userEvent.type(screen.getByLabelText("Label"), "Buy train tickets");
      await userEvent.selectOptions(screen.getByLabelText("Assignee"), "p1");
      await userEvent.type(screen.getByLabelText("Due on"), "2026-10-08");
      await userEvent.click(screen.getByRole("button", { name: "Save task" }));

      expect(api.checklist.create).toHaveBeenCalledWith({
        tripId: "t1",
        label: "Buy train tickets",
        personId: "p1",
        dueOn: "2026-10-08",
      });
      expect(await screen.findByText("Buy train tickets")).toBeInTheDocument();
    });

    it("edits a task and clears nullable fields to null", async () => {
      const api = {
        checklist: {
          list: vi.fn(async () => [item({ personId: "p1", dueOn: "2026-10-08" })]),
          update: vi.fn(async (id: string, input: Record<string, unknown>) =>
            item({ id, ...input }),
          ),
          setDone: vi.fn(),
        },
      };
      renderTab(api);
      await screen.findByText("Pack passports");

      await userEvent.click(screen.getByRole("button", { name: "Edit task" }));
      const labelInput = screen.getByLabelText("Label");
      await userEvent.clear(labelInput);
      await userEvent.type(labelInput, "Pack passports & visas");
      await userEvent.selectOptions(screen.getByLabelText("Assignee"), "");
      await userEvent.clear(screen.getByLabelText("Due on"));
      await userEvent.click(screen.getByRole("button", { name: "Save task" }));

      expect(api.checklist.update).toHaveBeenCalledWith("c1", {
        label: "Pack passports & visas",
        personId: null,
        dueOn: null,
      });
      expect(await screen.findByText("Pack passports & visas")).toBeInTheDocument();
    });

    it("deletes a task and preserves list state if deletion fails", async () => {
      let shouldFail = true;
      const api = {
        checklist: {
          list: vi.fn(async () => [item()]),
          remove: vi.fn(async () => {
            if (shouldFail) throw new Error("500");
          }),
          setDone: vi.fn(),
        },
      };
      renderTab(api);
      await screen.findByText("Pack passports");

      await userEvent.click(screen.getByRole("button", { name: "Delete task" }));
      expect(await screen.findByRole("alert")).toBeInTheDocument();
      expect(screen.getByText("Pack passports")).toBeInTheDocument();

      shouldFail = false;
      await userEvent.click(screen.getByRole("button", { name: "Delete task" }));
      await vi.waitFor(() => {
        expect(screen.queryByText("Pack passports")).not.toBeInTheDocument();
      });
    });

    it("applies a packing template, skips case-insensitive duplicates, and preserves items on partial failure", async () => {
      let nextId = 1;
      const api = {
        checklist: {
          list: vi.fn(async () => [item({ id: "c0", label: "  reef-safe sunscreen  " })]),
          create: vi.fn(async (input: { tripId: string; label: string }) => {
            if (input.label === "Sunglasses & sun hat") {
              throw new Error("500");
            }
            return item({ id: `t-${nextId++}`, label: input.label });
          }),
          setDone: vi.fn(),
        },
      };
      renderTab(api);
      await screen.findByText("reef-safe sunscreen");

      const picker = screen.getByLabelText("Add packing template");
      await userEvent.selectOptions(picker, "beach");

      // First non-duplicate ("Swimsuits & cover-ups") succeeded, second failed, existing item kept.
      expect(await screen.findByRole("alert")).toBeInTheDocument();
      expect(screen.getByText("reef-safe sunscreen")).toBeInTheDocument();
      expect(screen.getByText("Swimsuits & cover-ups")).toBeInTheDocument();
      // Duplicate ("Reef-safe sunscreen") was skipped and never sent to create.
      expect(api.checklist.create).not.toHaveBeenCalledWith(
        expect.objectContaining({ label: "Reef-safe sunscreen" }),
      );
    });

    it("labels shared trip checklists as private to the household", async () => {
      const api = { checklist: { list: vi.fn(async () => [item()]), setDone: vi.fn() } };
      asRole(
        "owner",
        <ChecklistTab
          tripId="t1"
          people={PEOPLE as never}
          api={api as never}
          sharedTrip
          householdName="Alpha Family"
        />,
      );
      expect(await screen.findByText(/Private to Alpha Family/i)).toBeInTheDocument();
    });
  });
});
