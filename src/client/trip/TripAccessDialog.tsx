import { useEffect, useId, useRef, useState } from "react";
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
import { useAnnounce } from "../components/LiveAnnouncer.js";
import { SrOnly } from "../components/SrOnly.js";
import { LoadingState } from "../components/StatusMessage.js";
import { useIsOffline } from "../lib/connectivity.js";
import { errorMessage } from "../lib/errors.js";
import { UpgradePrompt, isFeatureLocked, useBilling } from "../components/UpgradePrompt.js";
import { CARDS_OPTIMIZER_ENABLED } from "../lib/features.js";

const COLLABORATOR_LABELS: Record<CollaboratorRole, string> = {
  contributor: "Can add their own",
  viewer: "Can view shared",
};

const COPY_FEEDBACK_MS = 2000;
const OFFLINE_ACTION_TITLE = "Unavailable while offline";
const HOST_OFFLINE_MESSAGE =
  "You are offline. Reconnect to invite, change access, or remove people and households.";
const SHARED_OFFLINE_MESSAGE = "You are offline. Reconnect to leave this shared trip.";

type ArmedHouseholdTarget = { kind: "invite"; id: string } | { kind: "household"; id: string };

type GuestPendingFocus =
  | { kind: "arm"; id: string }
  | { kind: "afterRemove"; nextId: string | null };

type HouseholdPendingFocus =
  | { kind: "arm"; key: string }
  | { kind: "afterRemoveInvite"; nextId: string | null }
  | { kind: "afterRemoveHousehold"; nextId: string | null };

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
  const offline = useIsOffline();
  const announce = useAnnounce();

  useEffect(() => {
    if (!trip.isSharedTrip && offline) {
      announce(HOST_OFFLINE_MESSAGE);
    }
  }, [announce, offline, trip.isSharedTrip]);

  if (trip.isSharedTrip) {
    return (
      <SharedTripAccess trip={trip} api={api} offline={offline} onClose={onClose} onLeft={onLeft} />
    );
  }
  return (
    <Dialog title={`Share ${trip.title}`} onClose={onClose}>
      {offline && <p className="warning trip-access-offline">{HOST_OFFLINE_MESSAGE}</p>}
      <GuestAccess trip={trip} api={api} offline={offline} />
      <hr className="hr" />
      <HouseholdAccess trip={trip} api={api} offline={offline} />
    </Dialog>
  );
}

function GuestAccess({
  trip,
  api,
  offline,
}: {
  trip: Trip;
  api: typeof defaultApi;
  offline: boolean;
}) {
  const announce = useAnnounce();
  const idPrefix = useId();
  const [members, setMembers] = useState<TripMember[] | null>(null);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<TripMemberRole>("viewer");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [armedUserId, setArmedUserId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const headingRef = useRef<HTMLElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const armButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocusRef = useRef<GuestPendingFocus | null>(null);
  const link = `${window.location.origin}/trips/${encodeURIComponent(trip.id)}`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setArmedUserId(null);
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

  useEffect(() => {
    if (armedUserId !== null) {
      cancelBtnRef.current?.focus();
    }
  }, [armedUserId]);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending || armedUserId !== null) return;
    if (pending.kind === "arm") {
      const btn = armButtonRefs.current.get(pending.id);
      if (btn) {
        btn.focus();
        pendingFocusRef.current = null;
      }
      return;
    }
    if (pending.nextId) {
      const btn = armButtonRefs.current.get(pending.nextId);
      if (btn) {
        btn.focus();
        pendingFocusRef.current = null;
        return;
      }
    }
    headingRef.current?.focus();
    pendingFocusRef.current = null;
  }, [armedUserId]);

  function disarmAndRefocus(userId: string) {
    pendingFocusRef.current = { kind: "arm", id: userId };
    setArmedUserId(null);
  }

  async function invite() {
    setArmedUserId(null);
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
    const currentList = members ?? [];
    const idx = currentList.findIndex((item) => item.userId === member.userId);
    const remaining = currentList.filter((item) => item.userId !== member.userId);
    const nextId =
      idx >= 0 && remaining.length > 0
        ? (remaining[Math.min(idx, remaining.length - 1)]?.userId ?? null)
        : null;

    setBusy(true);
    setError(null);
    try {
      await api.trips.removeMember(trip.id, member.userId);
      pendingFocusRef.current = { kind: "afterRemove", nextId };
      setMembers((current) => current?.filter((item) => item.userId !== member.userId) ?? []);
      setArmedUserId(null);
      announce(`Removed ${member.email}.`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(link);
      if (!mountedRef.current) return;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      setCopied(true);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, COPY_FEEDBACK_MS);
    } catch {
      if (!mountedRef.current) return;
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
            disabled={offline}
            onChange={(event) => {
              setArmedUserId(null);
              setEmail(event.target.value);
            }}
          />
        </label>
        <label className="field">
          <span>Access</span>
          <select
            value={role}
            disabled={offline}
            onChange={(event) => {
              setArmedUserId(null);
              setRole(event.target.value as TripMemberRole);
            }}
          >
            <option value="viewer">Can view</option>
            <option value="editor">Can edit</option>
          </select>
        </label>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || offline || email.trim() === ""}
          title={offline ? OFFLINE_ACTION_TITLE : undefined}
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
        <strong ref={headingRef} tabIndex={-1} style={{ fontSize: 13 }}>
          People with access
        </strong>
        {members === null && !error && <LoadingState as="span" />}
        {members?.length === 0 && (
          <span className="text-muted">Only household owners have access.</span>
        )}
        {members?.map((member) => {
          const isArmed = armedUserId === member.userId;
          const noteId = `${idPrefix}-guest-note-${member.userId}`;
          return (
            <div key={member.userId} className="card trip-access-row">
              <div className="trip-access-row-main">
                <span className="trip-access-row-label">{member.email}</span>
                <div className="trip-access-row-actions">
                  <span className="tag tag-neutral">
                    {member.role === "editor" ? "Can edit" : "Can view"}
                  </span>
                  {isArmed ? (
                    <fieldset
                      aria-label={`Confirm removing ${member.email}`}
                      className="trip-access-confirm-group"
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          event.preventDefault();
                          event.stopPropagation();
                          if (!busy) {
                            disarmAndRefocus(member.userId);
                          }
                        }
                      }}
                    >
                      <button
                        key="confirm-remove-guest"
                        type="button"
                        className="btn btn-danger btn-sm"
                        aria-describedby={noteId}
                        disabled={busy || offline}
                        title={offline ? OFFLINE_ACTION_TITLE : undefined}
                        onClick={() => void remove(member)}
                      >
                        Remove <SrOnly>{member.email}</SrOnly>
                      </button>
                      <button
                        key="cancel-remove-guest"
                        ref={cancelBtnRef}
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={busy}
                        onClick={() => disarmAndRefocus(member.userId)}
                      >
                        Cancel
                      </button>
                    </fieldset>
                  ) : (
                    <button
                      key="arm-remove-guest"
                      ref={(el) => {
                        if (el) armButtonRefs.current.set(member.userId, el);
                        else armButtonRefs.current.delete(member.userId);
                      }}
                      type="button"
                      className="btn btn-ghost btn-icon"
                      aria-label={`Remove ${member.email}`}
                      disabled={busy || offline}
                      title={offline ? OFFLINE_ACTION_TITLE : undefined}
                      onClick={() => setArmedUserId(member.userId)}
                    >
                      <Trash size={15} />
                    </button>
                  )}
                </div>
              </div>
              {isArmed && (
                <p id={noteId} className="text-muted trip-access-confirm-note">
                  Removes trip access and deletes notification subscriptions for this trip.
                </p>
              )}
            </div>
          );
        })}
      </div>

      <p className="text-muted" style={{ margin: 0 }}>
        Cloudflare Access must also allow the email to authenticate.
      </p>
    </section>
  );
}

function HouseholdAccess({
  trip,
  api,
  offline,
}: {
  trip: Trip;
  api: typeof defaultApi;
  offline: boolean;
}) {
  const announce = useAnnounce();
  const idPrefix = useId();
  const [households, setHouseholds] = useState<TripCollaboratorHousehold[] | null>(null);
  const [invites, setInvites] = useState<TripCollaboratorInvite[]>([]);
  const [role, setRole] = useState<CollaboratorRole>("contributor");
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [armed, setArmed] = useState<ArmedHouseholdTarget | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const sectionHeadingRef = useRef<HTMLElement | null>(null);
  const householdsHeadingRef = useRef<HTMLElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const armButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocusRef = useRef<HouseholdPendingFocus | null>(null);
  const billing = useBilling(api);
  const hostingLocked = isFeatureLocked(billing, "trip_collaboration_host");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  async function reload() {
    const result = await api.trips.collaborators(trip.id);
    setHouseholds(result.households);
    setInvites(result.invites.filter((invite) => invite.status === "pending"));
  }

  useEffect(() => {
    let cancelled = false;
    setArmed(null);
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

  useEffect(() => {
    if (armed !== null) {
      cancelBtnRef.current?.focus();
    }
  }, [armed]);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending || armed !== null) return;
    if (pending.kind === "arm") {
      const btn = armButtonRefs.current.get(pending.key);
      if (btn) {
        btn.focus();
        pendingFocusRef.current = null;
      }
      return;
    }
    if (pending.kind === "afterRemoveInvite") {
      if (pending.nextId) {
        const btn = armButtonRefs.current.get(`invite:${pending.nextId}`);
        if (btn) {
          btn.focus();
          pendingFocusRef.current = null;
          return;
        }
      }
      sectionHeadingRef.current?.focus();
      pendingFocusRef.current = null;
      return;
    }
    if (pending.nextId) {
      const btn = armButtonRefs.current.get(`household:${pending.nextId}`);
      if (btn) {
        btn.focus();
        pendingFocusRef.current = null;
        return;
      }
    }
    householdsHeadingRef.current?.focus();
    pendingFocusRef.current = null;
  }, [armed]);

  function disarmAndRefocus(target: ArmedHouseholdTarget) {
    pendingFocusRef.current = { kind: "arm", key: `${target.kind}:${target.id}` };
    setArmed(null);
  }

  async function run(action: () => Promise<unknown>, onSucceeded?: () => void) {
    setBusy(true);
    setError(null);
    try {
      await action();
      setArmed(null);
      onSucceeded?.();
      await reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function revokeInvite(invite: TripCollaboratorInvite) {
    const idx = invites.findIndex((item) => item.id === invite.id);
    const remaining = invites.filter((item) => item.id !== invite.id);
    const nextId =
      idx >= 0 && remaining.length > 0
        ? (remaining[Math.min(idx, remaining.length - 1)]?.id ?? null)
        : null;

    await run(
      () => api.trips.revokeCollaboratorInvite(trip.id, invite.id),
      () => {
        pendingFocusRef.current = { kind: "afterRemoveInvite", nextId };
        setInvites((current) => current.filter((item) => item.id !== invite.id));
        announce(`Removed ${COLLABORATOR_LABELS[invite.role].toLowerCase()} invite.`);
      },
    );
  }

  async function removeHousehold(household: TripCollaboratorHousehold) {
    const currentList = households ?? [];
    const idx = currentList.findIndex((item) => item.householdId === household.householdId);
    const remaining = currentList.filter((item) => item.householdId !== household.householdId);
    const nextId =
      idx >= 0 && remaining.length > 0
        ? (remaining[Math.min(idx, remaining.length - 1)]?.householdId ?? null)
        : null;

    await run(
      () => api.trips.removeCollaborator(trip.id, household.householdId),
      () => {
        pendingFocusRef.current = { kind: "afterRemoveHousehold", nextId };
        setHouseholds(
          (current) => current?.filter((item) => item.householdId !== household.householdId) ?? [],
        );
        announce(`Removed ${household.householdName}.`);
      },
    );
  }

  async function createLink() {
    setArmed(null);
    await run(async () => {
      const created = await api.trips.createCollaboratorInvite(trip.id, role);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      setLink(created.url);
      setCopied(false);
    });
  }

  async function copy() {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      if (!mountedRef.current) return;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      setCopied(true);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, COPY_FEEDBACK_MS);
    } catch {
      if (!mountedRef.current) return;
      setError("Couldn't copy the link. Select and copy it manually.");
    }
  }

  return (
    <section aria-label="Collaborating households" style={{ display: "grid", gap: 12 }}>
      <strong ref={sectionHeadingRef} tabIndex={-1} style={{ fontSize: 14 }}>
        Collaborating households
      </strong>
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
              disabled={busy || offline}
              onChange={(event) => {
                setArmed(null);
                setRole(event.target.value as CollaboratorRole);
              }}
            >
              <option value="contributor">{COLLABORATOR_LABELS.contributor}</option>
              <option value="viewer">{COLLABORATOR_LABELS.viewer}</option>
            </select>
          </label>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || offline}
            title={offline ? OFFLINE_ACTION_TITLE : undefined}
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
          {invites.map((invite) => {
            const isArmed = armed?.kind === "invite" && armed.id === invite.id;
            const noteId = `${idPrefix}-invite-note-${invite.id}`;
            const armKey = `invite:${invite.id}`;
            return (
              <div key={invite.id} className="card trip-access-row">
                <div className="trip-access-row-main">
                  <span className="trip-access-row-label">
                    {COLLABORATOR_LABELS[invite.role]} · expires{" "}
                    {new Date(invite.expiresAt).toLocaleDateString()}
                  </span>
                  <div className="trip-access-row-actions">
                    {isArmed ? (
                      <fieldset
                        aria-label={`Confirm revoking ${COLLABORATOR_LABELS[invite.role]} invite`}
                        className="trip-access-confirm-group"
                        onKeyDown={(event) => {
                          if (event.key === "Escape") {
                            event.preventDefault();
                            event.stopPropagation();
                            if (!busy) {
                              disarmAndRefocus({ kind: "invite", id: invite.id });
                            }
                          }
                        }}
                      >
                        <button
                          key="confirm-revoke-invite"
                          type="button"
                          className="btn btn-danger btn-sm"
                          aria-describedby={noteId}
                          disabled={busy || offline}
                          title={offline ? OFFLINE_ACTION_TITLE : undefined}
                          onClick={() => void revokeInvite(invite)}
                        >
                          Revoke invite
                        </button>
                        <button
                          key="cancel-revoke-invite"
                          ref={cancelBtnRef}
                          type="button"
                          className="btn btn-ghost btn-sm"
                          disabled={busy}
                          onClick={() => disarmAndRefocus({ kind: "invite", id: invite.id })}
                        >
                          Cancel
                        </button>
                      </fieldset>
                    ) : (
                      <button
                        key="arm-revoke-invite"
                        ref={(el) => {
                          if (el) armButtonRefs.current.set(armKey, el);
                          else armButtonRefs.current.delete(armKey);
                        }}
                        type="button"
                        className="btn btn-ghost"
                        disabled={busy || offline}
                        title={offline ? OFFLINE_ACTION_TITLE : undefined}
                        aria-label={`Revoke ${COLLABORATOR_LABELS[invite.role]} invite`}
                        onClick={() => setArmed({ kind: "invite", id: invite.id })}
                      >
                        Revoke
                      </button>
                    )}
                  </div>
                </div>
                {isArmed && (
                  <p id={noteId} className="text-muted trip-access-confirm-note">
                    This invite link stops working immediately.
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div style={{ display: "grid", gap: 6 }}>
        <strong ref={householdsHeadingRef} tabIndex={-1} style={{ fontSize: 13 }}>
          Households on this trip
        </strong>
        {households === null && !error && <LoadingState as="span" />}
        {households?.length === 0 && <span className="text-muted">No other households yet.</span>}
        {households?.map((household) => {
          const isArmed = armed?.kind === "household" && armed.id === household.householdId;
          const noteId = `${idPrefix}-household-note-${household.householdId}`;
          const armKey = `household:${household.householdId}`;
          return (
            <div key={household.householdId} className="card trip-access-row">
              <div className="trip-access-row-main">
                <span className="trip-access-row-label">{household.householdName}</span>
                <div className="trip-access-row-actions">
                  <select
                    aria-label={`Access for ${household.householdName}`}
                    value={household.role}
                    disabled={busy || offline}
                    title={offline ? OFFLINE_ACTION_TITLE : undefined}
                    onChange={(event) => {
                      setArmed(null);
                      void run(() =>
                        api.trips.setCollaboratorRole(
                          trip.id,
                          household.householdId,
                          event.target.value as CollaboratorRole,
                        ),
                      );
                    }}
                  >
                    <option value="contributor">{COLLABORATOR_LABELS.contributor}</option>
                    <option value="viewer">{COLLABORATOR_LABELS.viewer}</option>
                  </select>
                  {isArmed ? (
                    <fieldset
                      aria-label={`Confirm removing ${household.householdName}`}
                      className="trip-access-confirm-group"
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          event.preventDefault();
                          event.stopPropagation();
                          if (!busy) {
                            disarmAndRefocus({ kind: "household", id: household.householdId });
                          }
                        }
                      }}
                    >
                      <button
                        key="confirm-remove-household"
                        type="button"
                        className="btn btn-danger btn-sm"
                        aria-describedby={noteId}
                        disabled={busy || offline}
                        title={offline ? OFFLINE_ACTION_TITLE : undefined}
                        onClick={() => void removeHousehold(household)}
                      >
                        Remove {household.householdName}
                      </button>
                      <button
                        key="cancel-remove-household"
                        ref={cancelBtnRef}
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={busy}
                        onClick={() =>
                          disarmAndRefocus({ kind: "household", id: household.householdId })
                        }
                      >
                        Cancel
                      </button>
                    </fieldset>
                  ) : (
                    <button
                      key="arm-remove-household"
                      ref={(el) => {
                        if (el) armButtonRefs.current.set(armKey, el);
                        else armButtonRefs.current.delete(armKey);
                      }}
                      type="button"
                      className="btn btn-ghost btn-icon"
                      aria-label={`Remove ${household.householdName}`}
                      disabled={busy || offline}
                      title={offline ? OFFLINE_ACTION_TITLE : undefined}
                      onClick={() => setArmed({ kind: "household", id: household.householdId })}
                    >
                      <Trash size={15} />
                    </button>
                  )}
                </div>
              </div>
              {isArmed && (
                <p id={noteId} className="text-muted trip-access-confirm-note">
                  Resets their shared bookings and decision options to private and re-seals
                  confirmation numbers.
                </p>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function SharedTripAccess({
  trip,
  api,
  offline,
  onClose,
  onLeft,
}: {
  trip: Trip;
  api: typeof defaultApi;
  offline: boolean;
  onClose: () => void;
  onLeft?: () => void;
}) {
  const announce = useAnnounce();
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const role = trip.collaboratorRole ?? "viewer";

  useEffect(() => {
    if (offline) {
      announce(SHARED_OFFLINE_MESSAGE);
    }
  }, [announce, offline]);

  async function leave() {
    if (!trip.viewerHouseholdId) return;
    setBusy(true);
    setError(null);
    try {
      await api.trips.removeCollaborator(trip.id, trip.viewerHouseholdId);
      announce(`Left ${trip.title}.`);
      onLeft?.();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Dialog title={`Shared trip: ${trip.title}`} onClose={onClose}>
      {offline && <p className="warning trip-access-offline">{SHARED_OFFLINE_MESSAGE}</p>}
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
            disabled={busy || offline}
            title={offline ? OFFLINE_ACTION_TITLE : undefined}
            onClick={() => void leave()}
          >
            <SignOut size={14} /> Yes, leave shared trip
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-primary"
            disabled={offline}
            title={offline ? OFFLINE_ACTION_TITLE : undefined}
            onClick={() => setArmed(true)}
          >
            <SignOut size={14} /> Leave shared trip
          </button>
        )}
      </div>
    </Dialog>
  );
}
