import { useEffect, useState } from "react";
import { Copy, LinkSimple, SignOut, Trash, UserPlus } from "@phosphor-icons/react";
import { api as defaultApi } from "../api/client.js";
import type {
  CollaboratorRole,
  Trip,
  TripCollaboratorHousehold,
  TripCollaboratorInvite,
  TripMember,
  TripMemberRole,
} from "../api/types.js";
import { Dialog } from "../components/Dialog.js";
import { FormField } from "../components/FormField.js";
import { LoadingState } from "../components/StatusMessage.js";
import { errorMessage } from "../lib/errors.js";
import { UpgradePrompt, isFeatureLocked, useBilling } from "../components/UpgradePrompt.js";
import { CARDS_OPTIMIZER_ENABLED } from "../lib/features.js";

const COLLABORATOR_LABELS: Record<CollaboratorRole, string> = {
  contributor: "Can add their own",
  viewer: "Can view shared",
};

/**
 * Trip access (#96). Two different kinds of access live here:
 *
 *  - individual guests (#85): one person, by email, sees THIS household's trip;
 *  - collaborating households: another whole household joins the trip and
 *    adds its OWN bookings, private to it unless slid to Shared.
 *
 * On a trip another household owns (`trip.isSharedTrip`), only the second
 * kind applies, and only one action: leave.
 */
export function TripAccessDialog({
  trip,
  api = defaultApi,
  onClose,
  onLeft,
}: {
  trip: Trip;
  api?: typeof defaultApi;
  onClose: () => void;
  /** After this household leaves a shared trip; the trip is gone for it. */
  onLeft?: () => void;
}) {
  if (trip.isSharedTrip) {
    return <SharedTripAccess trip={trip} api={api} onClose={onClose} onLeft={onLeft} />;
  }
  return (
    <Dialog title={`Share ${trip.title}`} onClose={onClose}>
      <GuestAccess trip={trip} api={api} />
      <hr className="hr" />
      <HouseholdAccess trip={trip} api={api} />
    </Dialog>
  );
}

function GuestAccess({ trip, api }: { trip: Trip; api: typeof defaultApi }) {
  const [members, setMembers] = useState<TripMember[] | null>(null);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<TripMemberRole>("viewer");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const link = `${window.location.origin}/trips/${encodeURIComponent(trip.id)}`;

  useEffect(() => {
    let cancelled = false;
    api.trips.members(trip.id).then(
      (result) => {
        if (!cancelled) setMembers(result);
      },
      (err) => {
        if (!cancelled) setError(errorMessage(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, trip.id]);

  async function invite() {
    setBusy(true);
    setError(null);
    try {
      const member = await api.trips.invite(trip.id, email, role);
      setMembers((current) =>
        [...(current ?? []).filter((item) => item.userId !== member.userId), member].sort((a, b) =>
          a.email.localeCompare(b.email),
        ),
      );
      setEmail("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function remove(member: TripMember) {
    setBusy(true);
    setError(null);
    try {
      await api.trips.removeMember(trip.id, member.userId);
      setMembers((current) => current?.filter((item) => item.userId !== member.userId) ?? []);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      setError("Couldn't copy the link. Select and copy it manually.");
    }
  }

  return (
    <section aria-label="Individual guests" style={{ display: "grid", gap: 12 }}>
      <strong style={{ fontSize: 14 }}>Individual guests</strong>
      <p className="text-muted" style={{ margin: 0 }}>
        Invite an email first, then send this link. The link does not grant access by itself.
      </p>

      <FormField label="Trip link">
        {(props) => (
          <div className="trip-access-link">
            <input {...props} value={link} readOnly />
            <button type="button" className="btn btn-secondary" onClick={() => void copyLink()}>
              <Copy size={14} /> {copied ? "Copied" : "Copy"}
            </button>
          </div>
        )}
      </FormField>

      <div className="trip-access-form">
        <label className="field">
          <span>Email</span>
          <input
            type="email"
            value={email}
            placeholder="traveler@example.com"
            onChange={(event) => setEmail(event.target.value)}
          />
        </label>
        <label className="field">
          <span>Access</span>
          <select value={role} onChange={(event) => setRole(event.target.value as TripMemberRole)}>
            <option value="viewer">Can view</option>
            <option value="editor">Can edit</option>
          </select>
        </label>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || email.trim() === ""}
          onClick={() => void invite()}
        >
          <UserPlus size={14} /> Invite
        </button>
      </div>

      {error && (
        <p className="warning" role="alert">
          {error}
        </p>
      )}

      <div style={{ display: "grid", gap: 6 }}>
        <strong style={{ fontSize: 13 }}>People with access</strong>
        {members === null && !error && <LoadingState as="span" />}
        {members?.length === 0 && (
          <span className="text-muted">Only household owners have access.</span>
        )}
        {members?.map((member) => (
          <div
            key={member.userId}
            className="card"
            style={{ padding: "10px 12px", display: "flex", alignItems: "center", gap: 10 }}
          >
            <span style={{ flex: 1 }}>{member.email}</span>
            <span className="tag tag-neutral">
              {member.role === "editor" ? "Can edit" : "Can view"}
            </span>
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              aria-label={`Remove ${member.email}`}
              disabled={busy}
              onClick={() => void remove(member)}
            >
              <Trash size={15} />
            </button>
          </div>
        ))}
      </div>

      <p className="text-muted" style={{ margin: 0 }}>
        Cloudflare Access must also allow the email to authenticate.
      </p>
    </section>
  );
}

function HouseholdAccess({ trip, api }: { trip: Trip; api: typeof defaultApi }) {
  const [households, setHouseholds] = useState<TripCollaboratorHousehold[] | null>(null);
  const [invites, setInvites] = useState<TripCollaboratorInvite[]>([]);
  const [role, setRole] = useState<CollaboratorRole>("contributor");
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const billing = useBilling(api);
  const hostingLocked = isFeatureLocked(billing, "trip_collaboration_host");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function reload() {
    const result = await api.trips.collaborators(trip.id);
    setHouseholds(result.households);
    setInvites(result.invites.filter((invite) => invite.status === "pending"));
  }

  useEffect(() => {
    let cancelled = false;
    api.trips.collaborators(trip.id).then(
      (result) => {
        if (cancelled) return;
        setHouseholds(result.households);
        setInvites(result.invites.filter((invite) => invite.status === "pending"));
      },
      (err) => {
        if (!cancelled) setError(errorMessage(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, trip.id]);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await action();
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function createLink() {
    await run(async () => {
      const created = await api.trips.createCollaboratorInvite(trip.id, role);
      setLink(created.url);
      setCopied(false);
    });
  }

  async function copy() {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      setError("Couldn't copy the link. Select and copy it manually.");
    }
  }

  return (
    <section aria-label="Collaborating households" style={{ display: "grid", gap: 12 }}>
      <strong style={{ fontSize: 14 }}>Collaborating households</strong>
      <p className="text-muted" style={{ margin: 0 }}>
        Invite another household to plan this trip with you. Each household's bookings stay private
        to it unless its owners slide them to Shared — and its{" "}
        {CARDS_OPTIMIZER_ENABLED ? "cards, people and other" : "people and other"} trips are never
        visible here.
      </p>

      {hostingLocked ? (
        <UpgradePrompt
          compact
          feature="trip_collaboration_host"
          title="Host multi-household trips"
          description="Upgrade to Family Pro to invite another household onto trips you host. Joining trips shared by others is always free."
        />
      ) : (
        <div className="trip-access-form">
          <label className="field">
            <span>Household access</span>
            <select
              aria-label="Household access"
              value={role}
              onChange={(event) => setRole(event.target.value as CollaboratorRole)}
            >
              <option value="contributor">{COLLABORATOR_LABELS.contributor}</option>
              <option value="viewer">{COLLABORATOR_LABELS.viewer}</option>
            </select>
          </label>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => void createLink()}
          >
            <LinkSimple size={14} /> Create invite link
          </button>
        </div>
      )}

      {link && (
        <FormField
          label="Single-use household invite (expires in 7 days)"
          hint="Shown once. Only an owner of the receiving household can accept it."
        >
          {(props) => (
            <div className="trip-access-link">
              <input {...props} value={link} readOnly aria-label="Household invite link" />
              <button type="button" className="btn btn-secondary" onClick={() => void copy()}>
                <Copy size={14} /> {copied ? "Copied" : "Copy"}
              </button>
            </div>
          )}
        </FormField>
      )}

      {error && (
        <p className="warning" role="alert">
          {error}
        </p>
      )}

      {invites.length > 0 && (
        <div style={{ display: "grid", gap: 6 }}>
          <strong style={{ fontSize: 13 }}>Pending household invites</strong>
          {invites.map((invite) => (
            <div
              key={invite.id}
              className="card"
              style={{ padding: "10px 12px", display: "flex", alignItems: "center", gap: 10 }}
            >
              <span style={{ flex: 1 }}>
                {COLLABORATOR_LABELS[invite.role]} · expires{" "}
                {new Date(invite.expiresAt).toLocaleDateString()}
              </span>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                aria-label={`Revoke ${COLLABORATOR_LABELS[invite.role]} invite`}
                onClick={() =>
                  void run(() => api.trips.revokeCollaboratorInvite(trip.id, invite.id))
                }
              >
                Revoke
              </button>
            </div>
          ))}
        </div>
      )}

      <div style={{ display: "grid", gap: 6 }}>
        <strong style={{ fontSize: 13 }}>Households on this trip</strong>
        {households === null && !error && <LoadingState as="span" />}
        {households?.length === 0 && <span className="text-muted">No other households yet.</span>}
        {households?.map((household) => (
          <div
            key={household.householdId}
            className="card"
            style={{ padding: "10px 12px", display: "flex", alignItems: "center", gap: 10 }}
          >
            <span style={{ flex: 1 }}>{household.householdName}</span>
            <select
              aria-label={`Access for ${household.householdName}`}
              value={household.role}
              disabled={busy}
              onChange={(event) =>
                void run(() =>
                  api.trips.setCollaboratorRole(
                    trip.id,
                    household.householdId,
                    event.target.value as CollaboratorRole,
                  ),
                )
              }
            >
              <option value="contributor">{COLLABORATOR_LABELS.contributor}</option>
              <option value="viewer">{COLLABORATOR_LABELS.viewer}</option>
            </select>
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              aria-label={`Remove ${household.householdName}`}
              disabled={busy}
              onClick={() =>
                void run(() => api.trips.removeCollaborator(trip.id, household.householdId))
              }
            >
              <Trash size={15} />
            </button>
          </div>
        ))}
      </div>
    </section>
  );
}

function SharedTripAccess({
  trip,
  api,
  onClose,
  onLeft,
}: {
  trip: Trip;
  api: typeof defaultApi;
  onClose: () => void;
  onLeft?: () => void;
}) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const role = trip.collaboratorRole ?? "viewer";

  async function leave() {
    if (!trip.viewerHouseholdId) return;
    setBusy(true);
    setError(null);
    try {
      await api.trips.removeCollaborator(trip.id, trip.viewerHouseholdId);
      onLeft?.();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Dialog title={`Shared trip: ${trip.title}`} onClose={onClose}>
      <p style={{ marginTop: 0 }}>
        {trip.ownerHouseholdName ?? "Another household"} shared this trip with{" "}
        {trip.viewerHouseholdName ?? "your household"} ({COLLABORATOR_LABELS[role].toLowerCase()}).
      </p>
      <p className="text-muted">
        Your bookings here stay private to your household unless you slide them to Shared. If you
        leave, everything you shared becomes private again and the trip disappears from your list.
      </p>
      {error && (
        <p className="warning" role="alert">
          {error}
        </p>
      )}
      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary" onClick={onClose}>
          Close
        </button>
        {armed ? (
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => void leave()}
          >
            <SignOut size={14} /> Yes, leave shared trip
          </button>
        ) : (
          <button type="button" className="btn btn-primary" onClick={() => setArmed(true)}>
            <SignOut size={14} /> Leave shared trip
          </button>
        )}
      </div>
    </Dialog>
  );
}
