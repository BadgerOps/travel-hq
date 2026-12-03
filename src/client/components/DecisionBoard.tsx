import { useEffect, useState } from "react";
import { api as defaultApi } from "../api/client.js";
import type {
  DecisionGroup,
  DecisionOption,
} from "../../server/repos/decision.js";
import type { CardWithPerks } from "../../server/repos/card.js";
import { SharingSlider } from "./SharingSlider.js";
import type { Sharing } from "../api/types.js";
const money = (c: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
    c / 100,
  );
export function DecisionBoard({
  tripId,
  api = defaultApi,
  canWrite,
  onChanged,
  collaborative = false,
  householdName = "your household",
  moderator = true,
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
}) {
  const [groups, setGroups] = useState<DecisionGroup[]>([]),
    [title, setTitle] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [cards, setCards] = useState<CardWithPerks[]>([]);
  useEffect(() => {
    void api.decisions
      .list(tripId)
      .then(setGroups)
      .catch((e) => setError(String(e)));
    if (canWrite)
      void api.cards
        .list()
        .then(setCards)
        .catch(() => {});
  }, [api, tripId, canWrite]);
  async function act(
    path: string,
    method: "POST" | "PUT" | "DELETE",
    body: unknown = {},
  ) {
    setBusy(true);
    setError("");
    try {
      await api.decisions.action(tripId, path, method, body);
      setGroups(await api.decisions.list(tripId));
      onChanged();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section>
      <h2>Decisions</h2>
      <p>
        Compare alternatives before adding a winner to your itinerary. Credit
        estimates use the selected unused statement credit; they do not reserve
        or spend it.
      </p>
      {error && <p role="alert">{error}</p>}
      {canWrite && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void act("", "POST", { title });
            setTitle("");
          }}
        >
          <label>
            Decision name{" "}
            <input
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <button disabled={busy}>Add decision</button>
        </form>
      )}
      {groups.map((g) => (
        <section className="card" key={g.id}>
          <h3>
            {g.title} — {g.status}
          </h3>
          {canWrite && g.status === "decided" && (
            <button
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    "Reopen this decision and remove its promoted booking, including any later edits?",
                  )
                )
                  void act(`/${g.id}/reopen`, "POST");
              }}
            >
              Reopen
            </button>
          )}
          {canWrite && g.status === "open" && (
            <button
              disabled={busy}
              onClick={() => void act(`/${g.id}`, "DELETE")}
            >
              Delete decision
            </button>
          )}
          <div
            style={{
              display: "flex",
              gap: 16,
              overflowX: "auto",
              alignItems: "stretch",
            }}
          >
            {g.options.map((o) => (
              <article
                className="card"
                key={o.id}
                style={{ minWidth: 240, flex: "1 0 240px" }}
              >
                <h4>{o.title}</h4>
                <p>
                  {o.kind} · {o.status}
                </p>
                {collaborative && o.ownedByViewer === false && (
                  <p className="tag tag-neutral shared-owner-tag">
                    Shared by {o.owner_household_name ?? "another household"}
                  </p>
                )}
                {o.cost_cents === null ? (
                  <p className="text-muted">Cost not shared</p>
                ) : (
                  <p>
                    {money(o.cost_cents)} + {(o.points_used ?? 0).toLocaleString()}{" "}
                    {o.points_program ?? "points"}
                  </p>
                )}
                {o.location && <p>{o.location}</p>}
                {o.starts_at && (
                  <p>
                    {new Date(o.starts_at).toLocaleString(undefined, {
                      timeZone: o.starts_at_tz ?? "UTC",
                    })}{" "}
                    ({o.starts_at_tz})
                  </p>
                )}
                {o.ends_at && (
                  <p>
                    Until{" "}
                    {new Date(o.ends_at).toLocaleString(undefined, {
                      timeZone: o.ends_at_tz ?? "UTC",
                    })}{" "}
                    ({o.ends_at_tz})
                  </p>
                )}
                {o.netCents !== null && <p>Net cost: {money(o.netCents)}</p>}
                {collaborative && canWrite && o.ownedByViewer !== false && (
                  <SharingSlider
                    compact
                    showConfirmation={false}
                    householdName={householdName}
                    disabled={busy}
                    value={{
                      visibility: o.visibility ?? "private",
                      shareCost: o.share_cost ?? false,
                      shareConfirmation: false,
                    }}
                    onChange={(next) =>
                      void act(`/${g.id}/options/${o.id}/sharing`, "PUT", {
                        visibility: next.visibility,
                        share_cost: next.shareCost,
                      })
                    }
                  />
                )}
                <p className="badge">
                  {o.cost_cents === null
                    ? "CPP hidden — cost not shared"
                    : o.cpp === null
                    ? "CPP unavailable — enter a comparable cash price"
                    : `${o.cpp.toFixed(2)} CPP`}
                </p>
                {o.votes.map((v) => (
                  <p key={v.user_id}>
                    {v.vote}
                    {v.note ? `: ${v.note}` : ""}
                  </p>
                ))}
                <Vote
                  option={o}
                  disabled={busy}
                  save={(vote, note) =>
                    void act(`/${g.id}/options/${o.id}/vote`, "PUT", {
                      vote,
                      note,
                    })
                  }
                />
                {canWrite && g.status === "open" && (o.ownedByViewer !== false || moderator) && (
                  <>
                    <button
                      disabled={busy}
                      onClick={() =>
                        void act(`/${g.id}/options/${o.id}/choose`, "POST")
                      }
                    >
                      Choose {o.title}
                    </button>
                    <button
                      disabled={busy}
                      onClick={() =>
                        void act(`/${g.id}/options/${o.id}`, "DELETE")
                      }
                    >
                      Delete option
                    </button>
                  </>
                )}
              </article>
            ))}
          </div>
          {canWrite && g.status === "open" && (
            <OptionForm
              cards={cards}
              busy={busy}
              collaborative={collaborative}
              householdName={householdName}
              save={(v) => act(`/${g.id}/options`, "POST", v)}
            />
          )}
        </section>
      ))}
      {groups.length === 0 && <p>No decisions yet.</p>}
    </section>
  );
}
function Vote({
  option,
  disabled,
  save,
}: {
  option: DecisionOption;
  disabled: boolean;
  save: (vote: string | null, note: string) => void;
}) {
  const [note, setNote] = useState("");
  return (
    <div>
      <label>
        Vote note for {option.title}
        <input
          value={note}
          maxLength={2000}
          onChange={(e) => setNote(e.target.value)}
        />
      </label>
      {(["up", "down", "favorite", null] as const).map((v) => (
        <button
          key={v ?? "clear"}
          disabled={disabled}
          onClick={() => save(v, note)}
        >
          {v ?? "Clear vote"}
        </button>
      ))}
    </div>
  );
}
function OptionForm({
  cards,
  busy,
  save,
  collaborative = false,
  householdName = "your household",
}: {
  cards: CardWithPerks[];
  busy: boolean;
  save: (v: unknown) => Promise<void>;
  collaborative?: boolean;
  householdName?: string;
}) {
  const [kind, setKind] = useState("other");
  const [sharing, setSharing] = useState<Sharing>({
    visibility: "private",
    shareCost: false,
    shareConfirmation: false,
  });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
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
          starts_at: String(f.get("start")) || null,
          starts_at_tz: f.get("start") ? String(f.get("timezone")) : null,
          ends_at: String(f.get("end")) || null,
          ends_at_tz: f.get("end") ? String(f.get("timezone")) : null,
          kind: String(f.get("kind")),
          cost_cents: Math.round(Number(f.get("cash")) * 100),
          points_used: Number(f.get("points")),
          points_program: String(f.get("program")) || null,
          cash_comparable_cents: f.get("comparable")
            ? Math.round(Number(f.get("comparable")) * 100)
            : null,
          credit_perk_id: f.get("credit") || null,
          ...(collaborative
            ? { visibility: sharing.visibility, share_cost: sharing.shareCost }
            : {}),
        });
      }}
    >
      <h4>Add option</h4>
      <label>
        Option title <input name="title" required maxLength={300} />
      </label>
      <label>
        Kind{" "}
        <select
          name="kind"
          value={kind}
          onChange={(e) => setKind(e.target.value)}
        >
          {["other", "flight", "lodging", "car", "activity"].map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
      </label>
      {kind === "flight" && (
        <>
          <label>
            Airline <input name="carrier" required />
          </label>
          <label>
            Flight number <input name="flightNumber" required />
          </label>
          <label>
            Origin airport{" "}
            <input name="originIata" required minLength={3} maxLength={3} />
          </label>
          <label>
            Destination airport{" "}
            <input
              name="destinationIata"
              required
              minLength={3}
              maxLength={3}
            />
          </label>
        </>
      )}
      {kind === "car" && (
        <label>
          Rental company <input name="vendor" required />
        </label>
      )}
      <label>
        Location <input name="location" />
      </label>
      <label>
        Start (ISO time with Z or offset){" "}
        <input name="start" placeholder="2026-12-15T10:00:00-07:00" />
      </label>
      <label>
        End (ISO time with Z or offset) <input name="end" />
      </label>
      <label>
        IANA timezone <input name="timezone" defaultValue="UTC" required />
      </label>
      <label>
        Cash ($){" "}
        <input name="cash" type="number" min="0" step="0.01" required />
      </label>
      <label>
        Points{" "}
        <input name="points" type="number" min="0" step="1" defaultValue="0" />
      </label>
      <label>
        Points program <input name="program" />
      </label>
      <label>
        Comparable cash price ($){" "}
        <input name="comparable" type="number" min="0" step="0.01" />
      </label>
      <label>
        Applicable household credit{" "}
        <select name="credit">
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
      </label>
      {collaborative && (
        <SharingSlider
          showConfirmation={false}
          householdName={householdName}
          value={sharing}
          onChange={setSharing}
        />
      )}
      <button disabled={busy}>Add option</button>
    </form>
  );
}
