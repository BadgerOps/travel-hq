import { useState } from "react";
import { api as defaultApi } from "../api/client.js";
import type { Card, CreateCardInput, RentalCdw, UpdateCardInput } from "../api/types.js";
import { errorMessage } from "../lib/errors.js";
import { Dialog } from "../components/Dialog.js";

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

  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (name.trim() === "") {
      setError("A card name is required.");
      return;
    }
    const trimmedBalance = balance.trim();
    const parsedBalance = trimmedBalance === "" ? null : Number(trimmedBalance);
    if (parsedBalance !== null && (!Number.isInteger(parsedBalance) || parsedBalance < 0)) {
      setError("Points balance must be a whole number.");
      return;
    }
    if (benefitsPhone.trim() !== "" && !/^[+0-9()\-.\s]{3,40}$/.test(benefitsPhone.trim())) {
      setError("Benefits phone must be a phone number.");
      return;
    }
    setBusy(true);
    setError(null);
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
      <form onSubmit={submit} style={{ display: "grid", gap: 14 }}>
        {error && (
          <p className="warning" role="alert" style={{ margin: 0 }}>
            {error}
          </p>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div className="field">
            <label htmlFor="cf-name">Card name</label>
            <input
              id="cf-name"
              className="input"
              value={name}
              placeholder="Sapphire Reserve"
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="cf-issuer">Issuer</label>
            <input
              id="cf-issuer"
              className="input"
              value={issuer}
              placeholder="Chase"
              onChange={(e) => setIssuer(e.target.value)}
            />
          </div>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div className="field">
            <label htmlFor="cf-program">Points program</label>
            <input
              id="cf-program"
              className="input"
              value={pointsProgram}
              placeholder="Ultimate Rewards"
              onChange={(e) => setPointsProgram(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="cf-balance">Points balance</label>
            <input
              id="cf-balance"
              className="input"
              inputMode="numeric"
              value={balance}
              placeholder="85000"
              onChange={(e) => setBalance(e.target.value)}
            />
          </div>
        </div>

        <fieldset className="card" style={{ display: "grid", gap: 12, padding: 12 }}>
          <legend style={{ padding: "0 6px", fontWeight: 650 }}>Travel protections</legend>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <div className="field">
              <label htmlFor="cf-cdw">Rental car CDW</label>
              <select
                id="cf-cdw"
                className="input"
                value={rentalCdw}
                onChange={(e) => setRentalCdw(e.target.value as RentalCdw | "")}
              >
                <option value="">Not recorded</option>
                <option value="primary">Primary</option>
                <option value="secondary">Secondary</option>
                <option value="none">No coverage</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="cf-phone">Benefits hotline</label>
              <input
                id="cf-phone"
                className="input"
                inputMode="tel"
                value={benefitsPhone}
                placeholder="+1 800 555 0100"
                onChange={(e) => setBenefitsPhone(e.target.value)}
              />
            </div>
          </div>
          <div className="field">
            <label htmlFor="cf-delay">Trip delay coverage</label>
            <textarea
              id="cf-delay"
              className="input"
              rows={2}
              value={tripDelayTerms}
              placeholder="Up to $500 per ticket after a 6-hour delay"
              onChange={(e) => setTripDelayTerms(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="cf-baggage">Baggage coverage</label>
            <textarea
              id="cf-baggage"
              className="input"
              rows={2}
              value={baggageTerms}
              placeholder="Delayed bags: $100/day for 5 days"
              onChange={(e) => setBaggageTerms(e.target.value)}
            />
          </div>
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
