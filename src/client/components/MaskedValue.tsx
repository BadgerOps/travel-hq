import { useEffect, useRef, useState } from "react";
import { useCanReveal } from "../api/identity.js";
import { StatusMessage } from "./StatusMessage.js";
import { SrOnly } from "./SrOnly.js";
import { isOfflineError } from "../lib/errors.js";
import { isOfflineNow } from "../lib/connectivity.js";

export function MaskedValue({
  masked,
  onReveal,
  /**
   * True when the masked number belongs to the row the signed-in account owns.
   *
   * It exists because "may I unmask this?" stopped being a question about role
   * alone. `PersonRepo.revealDocument` allows your OWN row at any role — a
   * viewer who can store a passport number but never read it back has a
   * write-only field, and no way to tell a typo from a correct entry. Every
   * other row is still role-gated, which is what `useCanReveal()` answers.
   *
   * Passing it does not grant anything: the server decides, and a caller that
   * lies gets the same 403 as before. It only stops the UI from hiding a
   * button that would have worked.
   */
  own = false,
  /** Names the value in the button's accessible label ("passport number"). */
  label,
}: {
  masked: string | null;
  onReveal: () => Promise<string | null>;
  own?: boolean;
  label?: string;
}) {
  const canReveal = useCanReveal();
  const [revealed, setRevealed] = useState<string | null>(null);
  const [failed, setFailed] = useState<"denied" | "offline" | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const revealButtonRef = useRef<HTMLButtonElement>(null);
  const hideButtonRef = useRef<HTMLButtonElement>(null);
  const errorRef = useRef<HTMLElement>(null);
  const focusTargetRef = useRef<"hide" | "reveal" | "error" | null>(null);

  useEffect(() => {
    const target = focusTargetRef.current;
    if (!target) return;
    focusTargetRef.current = null;
    if (target === "hide" && revealed !== null) {
      hideButtonRef.current?.focus();
    } else if (target === "reveal" && revealed === null) {
      revealButtonRef.current?.focus();
    } else if (target === "error" && failed) {
      errorRef.current?.focus();
    }
  }, [revealed, failed]);

  if (masked === null) return null;

  // A viewer's reveal of SOMEBODY ELSE'S number is a guaranteed 403 (the repos
  // throw ForbiddenError for that role), so rendering a button would be an
  // affordance that can only fail. Plain text, no dotted underline, no hover:
  // nothing to click. Their own row skips this — see `own`.
  if (!own && !canReveal) {
    return <span title="Only owners and admins can reveal stored numbers">{masked}</span>;
  }

  async function handleReveal() {
    if (busy || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const value = await onReveal();
      // A stored mask implies a stored value, so null here means the row
      // changed under us. Treated as a failure rather than rendered as an
      // empty string, which would read as "your passport number is blank".
      if (value === null) {
        focusTargetRef.current = "error";
        setFailed("denied");
      } else {
        focusTargetRef.current = "hide";
        setRevealed(value);
      }
    } catch (err) {
      // Distinguish offline failures (uncached reveal with no network) from
      // server permission refusals so travelers don't get told "not allowed to
      // see this" in airplane mode.
      focusTargetRef.current = "error";
      setFailed(isOfflineError(err) || isOfflineNow() ? "offline" : "denied");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <span className="masked-wrap">
      {revealed !== null ? (
        <span className="masked-revealed">
          <span>{revealed}</span>
          <button
            ref={hideButtonRef}
            type="button"
            className="masked-hide"
            onClick={() => {
              focusTargetRef.current = "reveal";
              setRevealed(null);
            }}
          >
            Hide <SrOnly>{label ?? "value"}</SrOnly>
          </button>
        </span>
      ) : !failed ? (
        <button
          ref={revealButtonRef}
          type="button"
          className="masked"
          aria-disabled={busy || undefined}
          aria-busy={busy || undefined}
          aria-label={label ? `Reveal ${label}` : undefined}
          title="Click to reveal — access is logged"
          onClick={() => void handleReveal()}
        >
          {masked}
        </button>
      ) : null}
      <span aria-live="polite">
        {revealed !== null ? (
          <span className="sr-only">{label ? `${label} revealed` : "Value revealed"}</span>
        ) : null}
      </span>
      {failed === "offline" ? (
        <StatusMessage
          as="span"
          variant="alert"
          ref={errorRef}
          tabIndex={-1}
          title="Connect to the internet to reveal this number"
        >
          {masked} · unavailable offline
        </StatusMessage>
      ) : failed === "denied" ? (
        // The two failures are not the same failure, so they do not say the same
        // thing. On somebody else's row a refusal is the expected outcome and
        // "not allowed" is the honest word. On your own row the server does not
        // refuse — you are permitted at any role — so a failure here means the
        // reveal did not happen for some other reason (the row changed under you,
        // the request did not land), and claiming a permission problem would send
        // you asking an owner to fix something that is not broken.
        own ? (
          <StatusMessage as="span" variant="alert" ref={errorRef} tabIndex={-1}>
            {masked} · could not be revealed
          </StatusMessage>
        ) : (
          <StatusMessage
            as="span"
            variant="alert"
            ref={errorRef}
            tabIndex={-1}
            title="The server refused this reveal"
          >
            {masked} · not allowed to see this
          </StatusMessage>
        )
      ) : null}
    </span>
  );
}
