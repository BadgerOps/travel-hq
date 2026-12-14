import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { api as defaultApi } from "../api/client.js";
import type { DecisionGroup, DecisionOption } from "../../server/repos/decision.js";
import type { CardWithPerks } from "../../server/repos/card.js";
import {
  ArrowCounterClockwise,
  CalendarBlank,
  Check,
  Heart,
  MapPin,
  Plus,
  Sparkle,
  ThumbsDown,
  ThumbsUp,
  Trash,
} from "@phosphor-icons/react";
import { SharingSlider } from "./SharingSlider.js";
import { DirectionsLink } from "./DirectionsLink.js";
import { useAnnounce } from "./LiveAnnouncer.js";
import { useIdentity } from "../api/identity.js";
import { UpgradePrompt, isFeatureLocked, useBilling } from "./UpgradePrompt.js";
import { CARDS_OPTIMIZER_ENABLED } from "../lib/features.js";
import { zonedToUtc } from "../lib/dates.js";
import "./decision-board.css";
import type { Sharing } from "../api/types.js";

const OPTION_ZONES = [
  "America/Los_Angeles",
  "America/Denver",
  "America/Boise",
  "America/Chicago",
  "America/New_York",
  "Pacific/Honolulu",
  "Europe/London",
  "Europe/Paris",
  "Europe/Lisbon",
  "Asia/Tokyo",
  "Australia/Sydney",
  "UTC",
] as const;

const KIND_OPTIONS: readonly { value: string; label: string }[] = [
  { value: "other", label: "Other" },
  { value: "flight", label: "Flight" },
  { value: "lodging", label: "Lodging" },
  { value: "car", label: "Car" },
  { value: "activity", label: "Activity" },
];

function defaultOptionTimezone(): string {
  try {
    const z = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (z) return z;
  } catch {
    // Fall back to UTC if Intl cannot determine a local zone.
  }
  return "UTC";
}

function optionZones(defaultTz: string): string[] {
  return [...new Set<string>([defaultTz, ...OPTION_ZONES])];
}

function toOptionIso(raw: string, tz: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/(?:Z|[+-]\d{2}:\d{2})$/i.test(trimmed)) return trimmed;
  return zonedToUtc(trimmed, tz);
}
const money = (c: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(c / 100);
export function DecisionBoard({
  tripId,
  api = defaultApi,
  canWrite,
  onChanged,
  collaborative = false,
  householdName = "your household",
  moderator = true,
  cardsEnabled = CARDS_OPTIMIZER_ENABLED,
}: {
  tripId: string;
  api?: typeof defaultApi;
  canWrite: boolean;
  onChanged: () => void;
  /** More than one household on the trip (#96): show owners and sliders. */
  collaborative?: boolean;
  householdName?: string;
  /** The trip's own household moderates other households' SHARED options. */
  moderator?: boolean;
  cardsEnabled?: boolean;
}) {
  const [groups, setGroups] = useState<DecisionGroup[]>([]),
    [title, setTitle] = useState(""),
    [error, setError] = useState(""),
    [busyScopes, setBusyScopes] = useState<Set<string>>(() => new Set()),
    [cards, setCards] = useState<CardWithPerks[]>([]);
  const busyScopesRef = useRef<Set<string>>(new Set());
  const viewerId = useIdentity()?.userId ?? null;
  const announce = useAnnounce();
  const billing = useBilling(api);
  const decisionLocked = !collaborative && isFeatureLocked(billing, "decision_board");
  useEffect(() => {
    void api.decisions
      .list(tripId)
      .then(setGroups)
      .catch((e) => setError(String(e)));
    if (canWrite && cardsEnabled)
      void api.cards
        .list()
        .then(setCards)
        .catch(() => {});
  }, [api, tripId, canWrite, cardsEnabled]);
  function isScopeBusy(scope: string): boolean {
    return busyScopes.has(scope);
  }
  async function act(
    scope: string,
    path: string,
    method: "POST" | "PUT" | "DELETE",
    body: unknown = {},
    announcement?: string,
  ) {
    if (busyScopesRef.current.has(scope)) return;
    busyScopesRef.current.add(scope);
    setBusyScopes(new Set(busyScopesRef.current));
    setError("");
    try {
      await api.decisions.action(tripId, path, method, body);
      setGroups(await api.decisions.list(tripId));
      onChanged();
      if (announcement) announce(announcement);
    } catch (e) {
      setError(String(e));
    } finally {
      busyScopesRef.current.delete(scope);
      setBusyScopes(new Set(busyScopesRef.current));
    }
  }
  const createDecisionBusy = isScopeBusy("create-decision");
  return (
    <section className="decision-board" aria-labelledby="decision-board-title">
      <header className="decision-board-head">
        <span className="card-kicker">Pre-Booking Decision Board</span>
        <h2 id="decision-board-title" className="decision-board-title">
          Decisions
        </h2>
        <p className="text-muted decision-board-desc">
          {cardsEnabled
            ? "Compare alternatives before adding a winner to your itinerary. Credit estimates use the selected unused statement credit; they do not reserve or spend it."
            : "Compare alternatives side by side and vote before adding a winner to your itinerary."}
        </p>
      </header>
      {error && (
        <p className="warning" role="alert">
          {error}
        </p>
      )}
      {canWrite &&
        (decisionLocked ? (
          <UpgradePrompt
            compact
            feature="decision_board"
            title="Pre-Booking Decision Boards"
            description="Compare flight, hotel, and activity options side by side and vote together in Family Pro."
          />
        ) : (
          <form
            className="decision-new-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (createDecisionBusy) return;
              void act("create-decision", "", "POST", { title });
              setTitle("");
            }}
          >
            <div className="field">
              <label htmlFor={`decision-new-${tripId}`}>Decision name</label>
              <input
                id={`decision-new-${tripId}`}
                className="input"
                required
                placeholder="e.g. Where do we stay in Lisbon?"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>
            <button
              type="submit"
              className="btn btn-primary"
              aria-disabled={createDecisionBusy || undefined}
              aria-busy={createDecisionBusy || undefined}
              onClick={(e) => {
                if (createDecisionBusy) e.preventDefault();
              }}
            >
              <Plus size={14} aria-hidden="true" /> Add decision
            </button>
          </form>
        ))}
      {groups.map((g) => {
        const decided = g.status === "decided";
        const openCount = g.options.filter((o) => o.status === "open").length;
        const groupScope = `group:${g.id}`;
        const addOptionScope = `group:${g.id}:add-option`;
        const groupBusy = isScopeBusy(groupScope);
        const addOptionBusy = isScopeBusy(addOptionScope);
        return (
          <section className="card decision-group" key={g.id} aria-label={g.title}>
            <div className="decision-group-head">
              <div className="decision-group-title">
                <h3>{g.title}</h3>
                {decided ? (
                  <span className="tag tag-ok">Decided</span>
                ) : (
                  <span className="tag tag-accent">
                    {openCount} open option{openCount === 1 ? "" : "s"}
                  </span>
                )}
              </div>
              <div className="decision-group-actions">
                {canWrite && decided && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    aria-disabled={groupBusy || undefined}
                    aria-busy={groupBusy || undefined}
                    onClick={() => {
                      if (groupBusy) return;
                      if (
                        window.confirm(
                          "Reopen this decision and remove its promoted booking, including any later edits?",
                        )
                      )
                        void act(groupScope, `/${g.id}/reopen`, "POST");
                    }}
                  >
                    <ArrowCounterClockwise size={13} aria-hidden="true" /> Reopen
                  </button>
                )}
                {canWrite && g.status === "open" && (
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    aria-disabled={groupBusy || undefined}
                    aria-busy={groupBusy || undefined}
                    onClick={() => {
                      if (groupBusy) return;
                      void act(
                        groupScope,
                        `/${g.id}`,
                        "DELETE",
                        {},
                        `Deleted decision ${g.title}.`,
                      );
                    }}
                  >
                    <Trash size={13} aria-hidden="true" /> Delete decision
                  </button>
                )}
              </div>
            </div>
            {g.options.length === 0 ? (
              <p className="text-muted decision-empty">
                No options yet
                {canWrite && g.status === "open" ? " — add the first one below." : "."}
              </p>
            ) : (
              <div className="grid-3 decision-options">
                {g.options.map((o) => {
                  const optionScope = `option:${o.id}`;
                  const optionBusy = isScopeBusy(optionScope) || groupBusy;
                  return (
                    <OptionCard
                      key={o.id}
                      option={o}
                      decided={decided}
                      viewerId={viewerId}
                      busy={optionBusy}
                      collaborative={collaborative}
                      householdName={householdName}
                      cardsEnabled={cardsEnabled}
                      canWrite={canWrite}
                      canManage={
                        canWrite && g.status === "open" && (o.ownedByViewer !== false || moderator)
                      }
                      onSharing={(next) =>
                        void act(optionScope, `/${g.id}/options/${o.id}/sharing`, "PUT", {
                          visibility: next.visibility,
                          share_cost: next.shareCost,
                        })
                      }
                      onVote={(vote, note) =>
                        void act(
                          optionScope,
                          `/${g.id}/options/${o.id}/vote`,
                          "PUT",
                          {
                            vote,
                            note,
                          },
                          vote ? `Vote saved for ${o.title}.` : `Vote removed for ${o.title}.`,
                        )
                      }
                      onChoose={() =>
                        void act(
                          optionScope,
                          `/${g.id}/options/${o.id}/choose`,
                          "POST",
                          {},
                          `${o.title} chosen and added to itinerary.`,
                        )
                      }
                      onDelete={() =>
                        void act(
                          optionScope,
                          `/${g.id}/options/${o.id}`,
                          "DELETE",
                          {},
                          `Deleted option ${o.title}.`,
                        )
                      }
                    />
                  );
                })}
              </div>
            )}
            {canWrite && g.status === "open" && (
              <OptionForm
                cards={cards}
                cardsEnabled={cardsEnabled}
                busy={addOptionBusy}
                collaborative={collaborative}
                householdName={householdName}
                save={(v) => act(addOptionScope, `/${g.id}/options`, "POST", v)}
              />
            )}
          </section>
        );
      })}
      {groups.length === 0 && (
        <div className="card decision-empty-card">
          <span className="card-title">No decisions yet.</span>
          <p className="card-body">
            Start one to line up flights, stays or activities side by side and vote on them
            together.
          </p>
        </div>
      )}
    </section>
  );
}

const VOTES = [
  { value: "favorite", label: "Top pick", Icon: Heart },
  { value: "up", label: "Yes", Icon: ThumbsUp },
  { value: "down", label: "Pass", Icon: ThumbsDown },
] as const;

function formatWhen(at: string, tz: string | null): string {
  return new Date(at).toLocaleString(undefined, {
    timeZone: tz ?? "UTC",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * "Dec 15, 10:00 AM → Dec 15, 6:00 PM America/Denver" when both ends share a
 * zone; each end labelled with its own zone when they differ (a flight from
 * Denver to Lisbon), and "Until …" for an end-only option. A bare instant
 * without its zone is a guess for anyone not standing in it.
 */
function OptionTimes({ option: o }: { option: DecisionOption }) {
  const zone = (tz: string | null) => tz && <span className="option-tz"> {tz}</span>;
  if (!o.starts_at) {
    return (
      <>
        Until {formatWhen(o.ends_at!, o.ends_at_tz)}
        {zone(o.ends_at_tz)}
      </>
    );
  }
  const sameZone = !o.ends_at || (o.ends_at_tz ?? null) === (o.starts_at_tz ?? null);
  return (
    <>
      {formatWhen(o.starts_at, o.starts_at_tz)}
      {!sameZone && zone(o.starts_at_tz)}
      {o.ends_at && ` → ${formatWhen(o.ends_at, o.ends_at_tz)}`}
      {sameZone ? zone(o.starts_at_tz) : zone(o.ends_at_tz)}
    </>
  );
}

function OptionCard({
  option: o,
  decided,
  viewerId,
  busy,
  collaborative,
  householdName,
  cardsEnabled,
  canWrite,
  canManage,
  onSharing,
  onVote,
  onChoose,
  onDelete,
}: {
  option: DecisionOption;
  decided: boolean;
  viewerId: string | null;
  busy: boolean;
  collaborative: boolean;
  householdName: string;
  cardsEnabled: boolean;
  canWrite: boolean;
  canManage: boolean;
  onSharing: (next: Sharing) => void;
  onVote: (vote: string | null, note: string) => void;
  onChoose: () => void;
  onDelete: () => void;
}) {
  const winner = decided && o.status === "chosen";
  const archived = decided && !winner;
  const credited = o.cost_cents !== null && o.netCents !== null && o.netCents < o.cost_cents;
  const notes = o.votes.filter((v) => v.note);
  const className = ["option-card", winner && "is-winner", archived && "is-archived"]
    .filter(Boolean)
    .join(" ");
  return (
    <article className={className} aria-label={o.title}>
      <div className="option-card-top">
        {winner ? (
          <span className="tag tag-ok">
            <Check size={12} weight="bold" aria-hidden="true" /> Chosen &amp; Added to Itinerary
          </span>
        ) : (
          <span className="tag tag-neutral">{archived ? "Not chosen" : "Candidate"}</span>
        )}
        <span className="tag tag-neutral option-kind">{o.kind}</span>
        {collaborative && o.ownedByViewer === false && (
          <span className="tag tag-shared shared-owner-tag">
            Shared by {o.owner_household_name ?? "another household"}
          </span>
        )}
      </div>
      <h4 className="card-title option-title">{o.title}</h4>
      {(o.location || o.starts_at || o.ends_at) && (
        <div className="option-meta">
          {o.location && (
            <span className="booking-location-row">
              <span>
                <MapPin size={12} aria-hidden="true" /> {o.location}
              </span>
              <DirectionsLink target={{ address: o.location, label: o.title }} compact />
            </span>
          )}
          {(o.starts_at || o.ends_at) && (
            <span className="option-when">
              <CalendarBlank size={12} aria-hidden="true" /> <OptionTimes option={o} />
            </span>
          )}
        </div>
      )}

      <div className="option-cost">
        {o.cost_cents === null ? (
          <p className="text-muted option-cost-hidden">Cost not shared</p>
        ) : (
          <div className="option-price">
            {money(o.cost_cents)}
            {cardsEnabled && (o.points_used ?? 0) > 0 && (
              <span className="option-points">
                {" "}
                + {(o.points_used ?? 0).toLocaleString()} {o.points_program ?? "points"}
              </span>
            )}
          </div>
        )}
        {cardsEnabled && credited && (
          <div className="option-net">
            <Sparkle size={12} aria-hidden="true" /> Net {money(o.netCents!)} after credit
          </div>
        )}
        {cardsEnabled && (
          <span className={`tag option-cpp ${o.cpp === null ? "tag-neutral" : "tag-accent"}`}>
            {o.cost_cents === null
              ? "CPP hidden — cost not shared"
              : o.cpp === null
                ? "CPP unavailable — enter a comparable cash price"
                : `${o.cpp.toFixed(2)} CPP`}
          </span>
        )}
      </div>

      {collaborative && canWrite && o.ownedByViewer !== false && (
        <SharingSlider
          compact
          showConfirmation={false}
          householdName={householdName}
          busy={busy}
          value={{
            visibility: o.visibility ?? "private",
            shareCost: o.share_cost ?? false,
            shareConfirmation: false,
          }}
          onChange={onSharing}
        />
      )}

      {notes.length > 0 && (
        <ul className="option-notes">
          {notes.map((v) => (
            <li key={v.user_id}>
              <span className="option-note-vote">
                {VOTES.find((x) => x.value === v.vote)?.label ?? v.vote}
              </span>{" "}
              {v.note}
            </li>
          ))}
        </ul>
      )}

      <Vote option={o} viewerId={viewerId} busy={busy} save={onVote} />

      {canManage && (
        <div className="option-actions">
          <button
            type="button"
            className="btn btn-primary option-choose"
            aria-disabled={busy || undefined}
            aria-busy={busy || undefined}
            onClick={() => {
              if (busy) return;
              onChoose();
            }}
          >
            Choose {o.title}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm option-delete"
            aria-disabled={busy || undefined}
            aria-busy={busy || undefined}
            onClick={() => {
              if (busy) return;
              onDelete();
            }}
          >
            <Trash size={12} aria-hidden="true" /> Delete option
          </button>
        </div>
      )}
    </article>
  );
}

function Vote({
  option,
  viewerId,
  busy,
  save,
}: {
  option: DecisionOption;
  viewerId: string | null;
  busy: boolean;
  save: (vote: string | null, note: string) => void;
}) {
  const [note, setNote] = useState("");
  const mine = viewerId ? (option.votes.find((v) => v.user_id === viewerId)?.vote ?? null) : null;
  const noteId = `vote-note-${option.id}`;
  return (
    <div className="vote-block">
      {/* biome-ignore lint/a11y/useSemanticElements: non-form ARIA group container */}
      <div className="vote-bar" role="group" aria-label={`Votes for ${option.title}`}>
        {VOTES.map(({ value, label, Icon }) => {
          const count = option.votes.filter((v) => v.vote === value).length;
          const active = mine === value;
          return (
            <button
              key={value}
              type="button"
              className={`vote-btn${active ? " active" : ""}`}
              aria-pressed={active}
              aria-disabled={busy || undefined}
              aria-busy={busy || undefined}
              onClick={() => {
                if (busy) return;
                save(value, note);
              }}
            >
              <Icon size={13} weight={active ? "fill" : "regular"} aria-hidden="true" /> {label}{" "}
              <span className="vote-count">{count}</span>
            </button>
          );
        })}
        <button
          type="button"
          className="btn btn-ghost btn-sm vote-clear"
          aria-disabled={busy || undefined}
          aria-busy={busy || undefined}
          onClick={() => {
            if (busy) return;
            save(null, note);
          }}
        >
          Clear vote
        </button>
      </div>
      <label htmlFor={noteId} className="sr-only">
        Vote note for {option.title}
      </label>
      <input
        id={noteId}
        className="input vote-note"
        placeholder="Add a note with your vote (optional)"
        value={note}
        maxLength={2000}
        onChange={(e) => setNote(e.target.value)}
      />
    </div>
  );
}
function OptionForm({
  cards,
  cardsEnabled,
  busy,
  save,
  collaborative = false,
  householdName = "your household",
}: {
  cards: CardWithPerks[];
  cardsEnabled: boolean;
  busy: boolean;
  save: (v: unknown) => Promise<void>;
  collaborative?: boolean;
  householdName?: string;
}) {
  const [kind, setKind] = useState("other");
  const id = useId();
  const defaultTz = defaultOptionTimezone();
  const zones = optionZones(defaultTz);
  const [sharing, setSharing] = useState<Sharing>({
    visibility: "private",
    shareCost: false,
    shareConfirmation: false,
  });
  return (
    <form
      className="decision-option-form"
      aria-label="Add an option"
      onSubmit={(e) => {
        e.preventDefault();
        if (busy) return;
        const f = new FormData(e.currentTarget);
        const tz = String(f.get("timezone")) || defaultTz;
        const startIso = toOptionIso(String(f.get("start") ?? ""), tz);
        const endIso = toOptionIso(String(f.get("end") ?? ""), tz);
        void save({
          title: String(f.get("title")),
          details:
            kind === "flight"
              ? {
                  carrier: String(f.get("carrier")),
                  flightNumber: String(f.get("flightNumber")),
                  originIata: String(f.get("originIata")),
                  destinationIata: String(f.get("destinationIata")),
                }
              : kind === "lodging"
                ? { propertyName: String(f.get("title")) }
                : kind === "car"
                  ? { vendor: String(f.get("vendor")) }
                  : {},
          location: String(f.get("location")) || null,
          starts_at: startIso,
          starts_at_tz: startIso ? tz : null,
          ends_at: endIso,
          ends_at_tz: endIso ? tz : null,
          kind: String(f.get("kind")),
          cost_cents: Math.round(Number(f.get("cash")) * 100),
          points_used: cardsEnabled ? Number(f.get("points")) : 0,
          points_program: cardsEnabled ? String(f.get("program")) || null : null,
          cash_comparable_cents:
            cardsEnabled && f.get("comparable")
              ? Math.round(Number(f.get("comparable")) * 100)
              : null,
          credit_perk_id: cardsEnabled ? f.get("credit") || null : null,
          ...(collaborative
            ? { visibility: sharing.visibility, share_cost: sharing.shareCost }
            : {}),
        });
      }}
    >
      <div className="decision-form-head">
        <span className="card-kicker">Add an option</span>
        <span className="text-muted">
          {cardsEnabled
            ? "Cash, points and a comparable price give you a CPP."
            : "Add details and price to compare options."}
        </span>
      </div>
      <div className="decision-form-grid">
        <F id={id} name="title" label="Option title" wide>
          <input id={`${id}-title`} className="input" name="title" required maxLength={300} />
        </F>
        <F id={id} name="kind" label="Kind">
          <select
            id={`${id}-kind`}
            className="input"
            name="kind"
            value={kind}
            onChange={(e) => setKind(e.target.value)}
          >
            {KIND_OPTIONS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </select>
        </F>
        {kind === "flight" && (
          <>
            <F id={id} name="carrier" label="Airline">
              <input id={`${id}-carrier`} className="input" name="carrier" required />
            </F>
            <F id={id} name="flightNumber" label="Flight number">
              <input id={`${id}-flightNumber`} className="input" name="flightNumber" required />
            </F>
            <F id={id} name="originIata" label="Origin airport">
              <input
                id={`${id}-originIata`}
                className="input"
                name="originIata"
                required
                minLength={3}
                maxLength={3}
              />
            </F>
            <F id={id} name="destinationIata" label="Destination airport">
              <input
                id={`${id}-destinationIata`}
                className="input"
                name="destinationIata"
                required
                minLength={3}
                maxLength={3}
              />
            </F>
          </>
        )}
        {kind === "car" && (
          <F id={id} name="vendor" label="Rental company">
            <input id={`${id}-vendor`} className="input" name="vendor" required />
          </F>
        )}
        <F id={id} name="location" label="Location">
          <input id={`${id}-location`} className="input" name="location" />
        </F>
        <F id={id} name="start" label="Start">
          <input id={`${id}-start`} className="input" type="datetime-local" name="start" />
        </F>
        <F id={id} name="end" label="End">
          <input id={`${id}-end`} className="input" type="datetime-local" name="end" />
        </F>
        <F id={id} name="timezone" label="Timezone">
          <select
            id={`${id}-timezone`}
            className="input"
            name="timezone"
            defaultValue={defaultTz}
            required
          >
            {zones.map((z) => (
              <option key={z} value={z}>
                {z}
              </option>
            ))}
          </select>
        </F>
        <F id={id} name="cash" label="Cash ($)">
          <input
            id={`${id}-cash`}
            className="input"
            name="cash"
            type="number"
            min="0"
            step="0.01"
            required
          />
        </F>
        {cardsEnabled && (
          <>
            <F id={id} name="points" label="Points">
              <input
                id={`${id}-points`}
                className="input"
                name="points"
                type="number"
                min="0"
                step="1"
                defaultValue="0"
              />
            </F>
            <F id={id} name="program" label="Points program">
              <input id={`${id}-program`} className="input" name="program" />
            </F>
            <F id={id} name="comparable" label="Comparable cash price ($)">
              <input
                id={`${id}-comparable`}
                className="input"
                name="comparable"
                type="number"
                min="0"
                step="0.01"
              />
            </F>
            <F id={id} name="credit" label="Applicable household credit" wide>
              <select id={`${id}-credit`} className="input" name="credit">
                <option value="">None</option>
                {cards.flatMap((c) =>
                  c.perks
                    .filter((p) => !p.usedThisPeriod && p.kind === "statement_credit")
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {c.name}: {p.name} ({money(p.valueCents ?? 0)})
                      </option>
                    )),
                )}
              </select>
            </F>
          </>
        )}
      </div>
      {collaborative && (
        <SharingSlider
          showConfirmation={false}
          householdName={householdName}
          value={sharing}
          onChange={setSharing}
        />
      )}
      <div className="decision-form-actions">
        <button
          type="submit"
          className="btn btn-primary"
          aria-disabled={busy || undefined}
          aria-busy={busy || undefined}
          onClick={(e) => {
            if (busy) e.preventDefault();
          }}
        >
          <Plus size={14} aria-hidden="true" /> Add option
        </button>
      </div>
    </form>
  );
}

/** One labelled field of the option form. */
function F({
  id,
  name,
  label,
  wide = false,
  children,
}: {
  id: string;
  name: string;
  label: string;
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`field${wide ? " field-wide" : ""}`}>
      <label htmlFor={`${id}-${name}`}>{label}</label>
      {children}
    </div>
  );
}
