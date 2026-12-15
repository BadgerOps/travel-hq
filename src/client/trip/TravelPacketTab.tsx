import { useState } from "react";
import { Printer } from "@phosphor-icons/react";
import type { Booking, CardWithPerks, Person, Trip } from "../api/types.js";
import {
  formatBookingWhen,
  formatDateRange,
  formatDayLabel,
  utcToZonedLocal,
} from "../lib/dates.js";
import { formatDeadline } from "../lib/cancellation.js";
import { RefundabilityBadge } from "../components/RefundabilityBadge.js";
import { DirectionsLink } from "../components/DirectionsLink.js";
import { CARDS_OPTIMIZER_ENABLED } from "../lib/features.js";
import { resolveBookingAddress } from "../../shared/location.js";
import { bookingMapTarget } from "../lib/maps.js";
import "./packet.css";

/**
 * The printable / offline Travel Packet & Coverage Sheet (#89).
 *
 * One page a family can print (or "Save as PDF") before leaving signal
 * behind: the itinerary in order with the local address of every stop, a
 * "What is covered?" table that ties each booking to the card that paid for
 * it and that card's protections and benefits hotline, and who to call.
 *
 * PRIVACY DEFAULT: no document numbers at all. A packet gets left in a hotel
 * lobby, photographed at a check-in desk, and forwarded to a relative — so
 * passports and Known Traveler Numbers appear only as "on file" with their
 * expiry. The opt-in toggle shows the already-MASKED endings the API hands
 * out (••••1234), never plaintext: this component has no reveal path, and
 * that is deliberate rather than an omission.
 */
export function TravelPacketTab({
  trip,
  bookings,
  travelers,
  people,
  cards,
  today,
  cardsEnabled = CARDS_OPTIMIZER_ENABLED,
}: {
  trip: Trip;
  bookings: Booking[];
  /** Trip membership: whose contacts and documents the packet lists. */
  travelers: Person[];
  /** Everyone in the household, to name the people on each booking. */
  people: Person[];
  /** Undefined when the viewer cannot see the household's cards. */
  cards: CardWithPerks[] | undefined;
  today: string;
  cardsEnabled?: boolean;
}) {
  const [showDocumentEndings, setShowDocumentEndings] = useState(false);
  const days = groupByLocalDay(bookings.filter((b) => b.status !== "cancelled"));
  const cardById = new Map((cardsEnabled ? (cards ?? []) : []).map((c) => [c.id, c]));
  const usedCards = cardsEnabled
    ? [
        ...new Map(
          bookings
            .map((b) => (b.paidWithCardId ? cardById.get(b.paidWithCardId) : undefined))
            .filter((c): c is CardWithPerks => c !== undefined)
            .map((c) => [c.id, c]),
        ).values(),
      ]
    : [];
  const nameOf = (id: string) => people.find((p) => p.id === id)?.displayName ?? null;

  return (
    <article className="travel-packet" aria-label={`Travel packet for ${trip.title}`}>
      <header className="packet-header">
        <div>
          <h2 className="packet-title heading-page">{trip.title} — Travel packet</h2>
          <p className="packet-sub">
            {trip.startsOn && formatDateRange(trip.startsOn, trip.endsOn, today)}
            {trip.startsOn && trip.destination && " · "}
            {trip.destination}
            <span className="packet-generated"> · Prepared {today}</span>
          </p>
        </div>
        <div className="packet-actions no-print">
          <label className="packet-toggle">
            <input
              type="checkbox"
              checked={showDocumentEndings}
              onChange={(e) => setShowDocumentEndings(e.target.checked)}
            />
            Show masked document endings
          </label>
          <button type="button" className="btn btn-primary" onClick={() => window.print()}>
            <Printer size={14} /> Print / save as PDF
          </button>
        </div>
      </header>
      <p className="packet-note no-print">
        Print this page or save it as a PDF to keep an offline copy. Document numbers are left out
        by default.
      </p>

      <section className="packet-section" aria-labelledby="packet-itinerary">
        <h3 id="packet-itinerary">Itinerary</h3>
        {days.length === 0 && <p className="packet-empty">No bookings yet.</p>}
        {days.map((day) => (
          <div key={day.date ?? "unscheduled"} className="packet-day">
            <h4 className="packet-day-label">
              {day.date ? formatDayLabel(day.date) : "Not yet scheduled"}
            </h4>
            <ol className="packet-items">
              {day.bookings.map((b) => {
                const address = addressOf(b);
                const names = b.personIds.map(nameOf).filter((n): n is string => n !== null);
                return (
                  <li key={b.id} className="packet-item" data-testid="packet-item">
                    <div className="packet-when">{formatBookingWhen(b, "Time TBD")}</div>
                    <div className="packet-what">
                      <div className="packet-item-title">
                        {b.title}{" "}
                        <span className="packet-kind">({KIND_LABELS[b.kind] ?? b.kind})</span>
                      </div>
                      {address && (
                        <div className="packet-address">
                          <span>{address}</span>
                          <DirectionsLink
                            target={bookingMapTarget(b)}
                            compact
                            className="no-print"
                          />
                        </div>
                      )}
                      {logisticsLine(b) && <div className="packet-detail">{logisticsLine(b)}</div>}
                      <div className="packet-detail">
                        {b.confirmationNumberMasked && (
                          <>Confirmation {b.confirmationNumberMasked}</>
                        )}
                        {b.confirmationNumberMasked && names.length > 0 && " · "}
                        {names.length > 0 && names.join(", ")}
                      </div>
                      {(b.refundability || b.cancelBy) && (
                        <div className="packet-detail">
                          <RefundabilityBadge value={b.refundability} />
                          {b.cancelBy && b.cancelByTz && (
                            <> Free cancellation until {formatDeadline(b.cancelBy, b.cancelByTz)}</>
                          )}
                        </div>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
          </div>
        ))}
      </section>

      {cardsEnabled && (
        <section className="packet-section" aria-labelledby="packet-coverage">
          <h3 id="packet-coverage">What is covered?</h3>
          {cards === undefined ? (
            <p className="packet-empty">Card protections are visible to household members only.</p>
          ) : (
            // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable table region must be keyboard-focusable (WCAG 2.1.1)
            <section className="table-scroll" tabIndex={0} aria-label="Booking card coverage table">
              <table className="packet-table">
                <caption className="sr-only">What is covered?</caption>
                <thead>
                  <tr>
                    <th scope="col">Booking</th>
                    <th scope="col">Paid with</th>
                    <th scope="col">Rental car</th>
                    <th scope="col">Trip delay</th>
                    <th scope="col">Baggage</th>
                    <th scope="col">Benefits hotline</th>
                  </tr>
                </thead>
                <tbody>
                  {bookings
                    .filter((b) => b.status !== "cancelled")
                    .map((b) => {
                      const card = b.paidWithCardId ? cardById.get(b.paidWithCardId) : undefined;
                      return (
                        <tr key={b.id} data-testid="coverage-row">
                          <th scope="row">{b.title}</th>
                          {card ? (
                            <>
                              <td>{card.name}</td>
                              <td>{card.rentalCdw ? CDW_LABELS[card.rentalCdw] : NOT_RECORDED}</td>
                              <td>{card.tripDelayTerms ?? NOT_RECORDED}</td>
                              <td>{card.baggageTerms ?? NOT_RECORDED}</td>
                              <td>
                                {card.benefitsPhone ? (
                                  <a href={telHref(card.benefitsPhone)}>{card.benefitsPhone}</a>
                                ) : (
                                  NOT_RECORDED
                                )}
                              </td>
                            </>
                          ) : (
                            <td colSpan={5} className="packet-muted">
                              No card recorded — coverage unknown
                            </td>
                          )}
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </section>
          )}
        </section>
      )}

      <section className="packet-section" aria-labelledby="packet-contacts">
        <h3 id="packet-contacts">Emergency contacts</h3>
        <ul className="packet-contacts">
          {travelers.map((p) => (
            <li key={p.id}>
              <strong>{p.displayName}</strong>
              {p.phone && (
                <>
                  {" · "}
                  <a href={telHref(p.phone)}>{p.phone}</a>
                </>
              )}
              {p.email && <> · {p.email}</>}
              {!p.phone && !p.email && (
                <span className="packet-muted"> · no contact details on file</span>
              )}
            </li>
          ))}
          {usedCards
            .filter((c) => c.benefitsPhone)
            .map((c) => (
              <li key={c.id}>
                <strong>{c.name} benefits</strong> ·{" "}
                <a href={telHref(c.benefitsPhone!)}>{c.benefitsPhone}</a>
              </li>
            ))}
          {travelers.length === 0 && usedCards.length === 0 && (
            <li className="packet-muted">No travelers on this trip yet.</li>
          )}
        </ul>
      </section>

      <section className="packet-section" aria-labelledby="packet-documents">
        <h3 id="packet-documents">Travel documents</h3>
        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable table region must be keyboard-focusable (WCAG 2.1.1) */}
        <section className="table-scroll" tabIndex={0} aria-label="Travel documents table">
          <table className="packet-table">
            <caption className="sr-only">Travel documents</caption>
            <thead>
              <tr>
                <th scope="col">Traveler</th>
                <th scope="col">Passport</th>
                <th scope="col">Known Traveler Number</th>
              </tr>
            </thead>
            <tbody>
              {travelers.map((p) => (
                <tr key={p.id} data-testid="document-row">
                  <th scope="row">{p.displayName}</th>
                  <td>
                    {p.passportNumberMasked || p.passportExpiry ? (
                      <>
                        On file
                        {showDocumentEndings &&
                          p.passportNumberMasked &&
                          ` (${p.passportNumberMasked})`}
                        {p.passportCountry && ` · ${p.passportCountry}`}
                        {p.passportExpiry && ` · expires ${p.passportExpiry}`}
                      </>
                    ) : (
                      <span className="packet-muted">Not on file</span>
                    )}
                  </td>
                  <td>
                    {p.knownTravelerNumberMasked ? (
                      <>
                        On file
                        {showDocumentEndings && ` (${p.knownTravelerNumberMasked})`}
                      </>
                    ) : (
                      <span className="packet-muted">Not on file</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      </section>
    </article>
  );
}

const NOT_RECORDED = "Not recorded";

const CDW_LABELS = { primary: "Primary CDW", secondary: "Secondary CDW", none: "No CDW" } as const;

const KIND_LABELS: Record<string, string> = {
  flight: "Flight",
  lodging: "Stay",
  car: "Car",
  activity: "Activity",
  other: "Other",
};

function telHref(phone: string): string {
  return `tel:${phone.replace(/[^+0-9]/g, "")}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * The local address someone actually needs to hand a taxi driver: the
 * property's street address, then a pickup point, then the booking's own
 * location — and the property name alongside an address that lacks it.
 */
export function addressOf(b: Booking): string | null {
  return resolveBookingAddress(b);
}

function logisticsLine(b: Booking): string | null {
  const d = asRecord(b.details);
  const parts: string[] = [];
  if (b.kind === "flight") {
    const flight = [text(d.carrier), text(d.flightNumber)].filter(Boolean).join(" ");
    const route = [text(d.originIata), text(d.destinationIata)].filter(Boolean).join(" → ");
    if (flight) parts.push(flight);
    if (route) parts.push(route);
    if (text(d.seat)) parts.push(`Seat ${text(d.seat)}`);
  }
  if (text(d.pickupTime)) parts.push(`Pickup ${text(d.pickupTime)}`);
  if (typeof d.arriveMinutesBefore === "number")
    parts.push(`arrive ${d.arriveMinutesBefore} min early`);
  if (text(d.returnTime)) parts.push(`Return ${text(d.returnTime)}`);
  if (text(d.dropoffLocation)) parts.push(`Drop-off ${text(d.dropoffLocation)}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

type PacketDay = { date: string | null; bookings: Booking[] };

/**
 * Chronological, grouped by the LOCAL date of each booking in its own zone —
 * the date printed on the confirmation, not the reader's. A stay with only
 * check-in/out dates joins its check-in day after that day's timed bookings;
 * anything with no date at all goes last under "Not yet scheduled".
 */
export function groupByLocalDay(bookings: Booking[]): PacketDay[] {
  const keyed = bookings.map((b) => {
    const local = b.startsAt && b.startsAtTz ? utcToZonedLocal(b.startsAt, b.startsAtTz) : "";
    const date = local.slice(0, 10) || text(asRecord(b.details).checkInDate) || null;
    return { b, date, sortKey: b.startsAt ?? null };
  });
  const byDate = new Map<string | null, typeof keyed>();
  for (const entry of keyed) {
    const list = byDate.get(entry.date);
    if (list) list.push(entry);
    else byDate.set(entry.date, [entry]);
  }
  const dates = [...byDate.keys()].sort((x, y) =>
    x === null ? 1 : y === null ? -1 : x < y ? -1 : x > y ? 1 : 0,
  );
  const days: PacketDay[] = dates.map((date) => ({
    date,
    bookings: byDate
      .get(date)!
      // Timed bookings by instant; a date-only stay after them, because a
      // check-in is an afternoon event and the morning flight comes first.
      .sort((x, y) => {
        if (x.sortKey === null || y.sortKey === null) {
          return x.sortKey === y.sortKey ? 0 : x.sortKey === null ? 1 : -1;
        }
        return Date.parse(x.sortKey) - Date.parse(y.sortKey);
      })
      .map(({ b }) => b),
  }));
  return days;
}
