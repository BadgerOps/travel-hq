import { useRef, useState } from "react";
import { api as defaultApi } from "../api/client.js";
import type { Card, CreateCardInput, RentalCdw, UpdateCardInput } from "../api/types.js";
import { errorMessage } from "../lib/errors.js";
import { Dialog } from "../components/Dialog.js";
import { focusFirstInvalid, FormField } from "../components/FormField.js";

/**
 * Create when `card` is absent, edit when present. Nothing here is sensitive
 * (no PAN, no last4 — by design, see the card-perks spec), so unlike
 * PersonForm every field seeds straight from the loaded card.
 *
 * The one subtlety is the balance: the server stamps balance_updated_at on
 * every pointsBalance write, so the key is sent only when the operator
 * actually changed it — otherwise renaming a card would silently "refresh"
 * a months-old balance.
 */
export function CardForm({
  card,
  api = defaultApi,
  onSaved,
  onClose,
}: {
  card?: Card;
  api?: typeof defaultApi;
  onSaved: (card: Card) => void;
  onClose: () => void;
}) {
  const editing = card !== undefined;

  const initialBalance =
    card?.pointsBalance === null || card === undefined ? "" : String(card.pointsBalance);
  const [name, setName] = useState(card?.name ?? "");
  const [issuer, setIssuer] = useState(card?.issuer ?? "");
  const [pointsProgram, setPointsProgram] = useState(card?.pointsProgram ?? "");
  const [balance, setBalance] = useState(initialBalance);
  // Travel protections (#89): what the travel packet prints beside every
  // booking this card paid for. "" in the CDW select means "not recorded",
  // which is different from a recorded "none".
  const [rentalCdw, setRentalCdw] = useState<RentalCdw | "">(card?.rentalCdw ?? "");
  const [tripDelayTerms, setTripDelayTerms] = useState(card?.tripDelayTerms ?? "");
  const [baggageTerms, setBaggageTerms] = useState(card?.baggageTerms ?? "");
  const [benefitsPhone, setBenefitsPhone] = useState(card?.benefitsPhone ?? "");

  const formRef = useRef<HTMLFormElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  function clearFieldError(field: string) {
    setFieldErrors((prev) => {
      if (!(field in prev)) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const nextErrors: Record<string, string> = {};
    if (name.trim() === "") {
      nextErrors.name = "A card name is required.";
    }
    const trimmedBalance = balance.trim();
    const parsedBalance = trimmedBalance === "" ? null : Number(trimmedBalance);
    if (parsedBalance !== null && (!Number.isInteger(parsedBalance) || parsedBalance < 0)) {
      nextErrors.balance = "Points balance must be a whole number.";
    }
    if (benefitsPhone.trim() !== "" && !/^[+0-9()\-.\s]{3,40}$/.test(benefitsPhone.trim())) {
      nextErrors.benefitsPhone = "Benefits phone must be a phone number.";
    }
    const invalidFields = Object.keys(nextErrors);
    if (invalidFields.length > 0) {
      setFieldErrors(nextErrors);
      setError(nextErrors[invalidFields[0]!]!);
      focusFirstInvalid(formRef.current, invalidFields);
      return;
    }
    setBusy(true);
    setError(null);
    setFieldErrors({});
    const blank = (value: string) => (value.trim() === "" ? null : value.trim());
    try {
      const saved = editing
        ? await api.cards.update(card.id, {
            name: name.trim(),
            issuer: issuer.trim() === "" ? null : issuer.trim(),
            pointsProgram: pointsProgram.trim() === "" ? null : pointsProgram.trim(),
            // Only when changed — see the docstring.
            ...(trimmedBalance === initialBalance ? {} : { pointsBalance: parsedBalance }),
            rentalCdw: rentalCdw === "" ? null : rentalCdw,
            tripDelayTerms: blank(tripDelayTerms),
            baggageTerms: blank(baggageTerms),
            benefitsPhone: blank(benefitsPhone),
          } satisfies UpdateCardInput)
        : await api.cards.create({
            name: name.trim(),
            ...(issuer.trim() === "" ? {} : { issuer: issuer.trim() }),
            ...(pointsProgram.trim() === "" ? {} : { pointsProgram: pointsProgram.trim() }),
            ...(parsedBalance === null ? {} : { pointsBalance: parsedBalance }),
            ...(rentalCdw === "" ? {} : { rentalCdw }),
            ...(blank(tripDelayTerms) === null ? {} : { tripDelayTerms: tripDelayTerms.trim() }),
            ...(blank(baggageTerms) === null ? {} : { baggageTerms: baggageTerms.trim() }),
            ...(blank(benefitsPhone) === null ? {} : { benefitsPhone: benefitsPhone.trim() }),
          } satisfies CreateCardInput);
      onSaved(saved);
    } catch (err) {
      // Never close on failure: a 403 (viewer) or a validation 400 must leave
      // the typed values on screen, matching PersonForm.
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog title={editing ? `Edit ${card.name}` : "Add card"} onClose={onClose}>
      <form ref={formRef} noValidate onSubmit={submit} style={{ display: "grid", gap: 14 }}>
        {error && (
          <p className="warning" role="alert" style={{ margin: 0 }}>
            {error}
          </p>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <FormField id="cf-name" label="Card name" required error={fieldErrors.name}>
            {(props) => (
              <input
                {...props}
                name="name"
                className="input"
                value={name}
                placeholder="Sapphire Reserve"
                onChange={(e) => {
                  setName(e.target.value);
                  clearFieldError("name");
                }}
              />
            )}
          </FormField>
          <FormField id="cf-issuer" label="Issuer">
            {(props) => (
              <input
                {...props}
                name="issuer"
                className="input"
                value={issuer}
                placeholder="Chase"
                onChange={(e) => setIssuer(e.target.value)}
              />
            )}
          </FormField>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <FormField id="cf-program" label="Points program">
            {(props) => (
              <input
                {...props}
                name="pointsProgram"
                className="input"
                value={pointsProgram}
                placeholder="Ultimate Rewards"
                onChange={(e) => setPointsProgram(e.target.value)}
              />
            )}
          </FormField>
          <FormField id="cf-balance" label="Points balance" error={fieldErrors.balance}>
            {(props) => (
              <input
                {...props}
                name="balance"
                className="input"
                inputMode="numeric"
                value={balance}
                placeholder="85000"
                onChange={(e) => {
                  setBalance(e.target.value);
                  clearFieldError("balance");
                }}
              />
            )}
          </FormField>
        </div>

        <fieldset className="card" style={{ display: "grid", gap: 12, padding: 12 }}>
          <legend style={{ padding: "0 6px", fontWeight: 650 }}>Travel protections</legend>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <FormField id="cf-cdw" label="Rental car CDW">
              {(props) => (
                <select
                  {...props}
                  name="rentalCdw"
                  className="input"
                  value={rentalCdw}
                  onChange={(e) => setRentalCdw(e.target.value as RentalCdw | "")}
                >
                  <option value="">Not recorded</option>
                  <option value="primary">Primary</option>
                  <option value="secondary">Secondary</option>
                  <option value="none">No coverage</option>
                </select>
              )}
            </FormField>
            <FormField id="cf-phone" label="Benefits hotline" error={fieldErrors.benefitsPhone}>
              {(props) => (
                <input
                  {...props}
                  name="benefitsPhone"
                  className="input"
                  inputMode="tel"
                  value={benefitsPhone}
                  placeholder="+1 800 555 0100"
                  onChange={(e) => {
                    setBenefitsPhone(e.target.value);
                    clearFieldError("benefitsPhone");
                  }}
                />
              )}
            </FormField>
          </div>
          <FormField id="cf-delay" label="Trip delay coverage">
            {(props) => (
              <textarea
                {...props}
                name="tripDelayTerms"
                className="input"
                rows={2}
                value={tripDelayTerms}
                placeholder="Up to $500 per ticket after a 6-hour delay"
                onChange={(e) => setTripDelayTerms(e.target.value)}
              />
            )}
          </FormField>
          <FormField id="cf-baggage" label="Baggage coverage">
            {(props) => (
              <textarea
                {...props}
                name="baggageTerms"
                className="input"
                rows={2}
                value={baggageTerms}
                placeholder="Delayed bags: $100/day for 5 days"
                onChange={(e) => setBaggageTerms(e.target.value)}
              />
            )}
          </FormField>
        </fieldset>

        <p className="text-muted" style={{ margin: 0, fontSize: 12 }}>
          Card numbers are never stored — a card is just its name, program, and perks.
        </p>

        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}
