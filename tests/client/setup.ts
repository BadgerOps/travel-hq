import "@testing-library/jest-dom/vitest";
import { configure } from "@testing-library/react";

// React.lazy dynamic imports (e.g. TripDetail tabs/dialogs) are transformed on
// demand by Vite's single main-thread server; under parallel worker contention
// in CI, first-load chunks can exceed RTL's 1000ms default asyncUtilTimeout.
configure({ asyncUtilTimeout: 5_000 });

// jsdom does not implement HTMLDialogElement.prototype.showModal() or close().
// Shim them so native <dialog> elements toggle their `open` attribute and work
// with React Testing Library role queries (`getByRole("dialog")`).
if (typeof HTMLDialogElement !== "undefined") {
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
      if (this.hasAttribute("open")) {
        throw new DOMException("Dialog is already open", "InvalidStateError");
      }
      this.setAttribute("open", "");
    };
  }
  if (!HTMLDialogElement.prototype.close) {
    HTMLDialogElement.prototype.close = function close(
      this: HTMLDialogElement,
      returnValue?: string,
    ) {
      if (!this.hasAttribute("open")) return;
      if (returnValue !== undefined) {
        this.returnValue = returnValue;
      }
      this.removeAttribute("open");
      this.dispatchEvent(new Event("close"));
    };
  }
}
