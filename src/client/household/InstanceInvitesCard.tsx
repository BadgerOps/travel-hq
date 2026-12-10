import { useEffect, useId, useState } from "react";
import { Copy, EnvelopeSimple } from "@phosphor-icons/react";
import { api as defaultApi } from "../api/client.js";
import type { CreatedHouseholdInvite, HouseholdInvite } from "../api/client.js";
import { errorMessage } from "../lib/errors.js";

/**
 * Instance-admin-only card for inviting someone to start their OWN family
 * household on this Travel HQ instance (`POST /api/admin/invites`). Sends a
 * formatted invite email and displays the one-time backup link.
 */
export function InstanceInvitesCard({ api = defaultApi }: { api?: typeof defaultApi }) {
  const [invites, setInvites] = useState<HouseholdInvite[] | null>(null);
  const [email, setEmail] = useState("");
  const [householdName, setHouseholdName] = useState("");
  const [created, setCreated] = useState<CreatedHouseholdInvite | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const listFn = api.admin?.invites?.list;
    if (!listFn) return;
    let cancelled = false;
    listFn().then(
      (rows) => {
        if (!cancelled) setInvites(rows);
      },
      (err) => {
        if (!cancelled) setError(errorMessage(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api]);

  async function create() {
    if (!api.admin?.invites?.create) return;
    setBusy(true);
    setError(null);
    setCopied(false);
    try {
      const invite = await api.admin.invites.create({
        email: email.trim(),
        ...(householdName.trim() ? { householdName: householdName.trim() } : {}),
      });
      setCreated(invite);
      setEmail("");
      setHouseholdName("");
      setInvites(await api.admin.invites.list());
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    if (!api.admin?.invites?.revoke) return;
    setError(null);
    try {
      const updated = await api.admin.invites.revoke(id);
      setInvites((rows) => (rows ?? []).map((row) => (row.id === id ? updated : row)));
      if (created?.id === id) setCreated(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function copy(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  const introHintId = useId();
  const createdHintId = useId();
  const pending = (invites ?? []).filter((invite) => invite.status === "pending");

  return (
    <section className="card settings-form" aria-label="Invite a new household">
      <h2 className="heading-section" style={{ margin: 0 }}>
        Invite a new family group
      </h2>
      <p id={introHintId} className="text-muted field-hint" style={{ margin: 0 }}>
        Instance admin only. Emails a one-time invitation (valid 14 days) so someone can found their
        own separate household on Travel HQ.
      </p>

      <div className="member-invite-form">
        <label className="field">
          <span>Email</span>
          <input
            type="email"
            value={email}
            placeholder="friend@example.com"
            aria-label="New household invite email"
            aria-describedby={introHintId}
            onChange={(event) => setEmail(event.target.value)}
          />
        </label>
        <label className="field">
          <span>Family group name (optional)</span>
          <input
            value={householdName}
            placeholder="e.g. The Smiths"
            aria-label="New household name"
            onChange={(event) => setHouseholdName(event.target.value)}
          />
        </label>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy || email.trim() === ""}
          onClick={() => void create()}
        >
          <EnvelopeSimple size={14} /> Send household invite
        </button>
      </div>

      {created && (
        <div role="status" style={{ display: "grid", gap: 6 }}>
          <p id={createdHintId} className="text-muted field-hint" style={{ margin: 0 }}>
            {created.emailDelivery?.status === "sent"
              ? `Invite email sent to ${created.email}. You can also copy the one-time link below:`
              : created.emailDelivery?.status === "failed"
                ? `Invite created, but the email could not be sent (${created.emailDelivery.reason}). Copy and share the link below:`
                : `Invite link created for ${created.email}. Copy and share it below:`}
          </p>
          <p className="member-invite-link" style={{ margin: 0 }}>
            <input
              readOnly
              value={created.url}
              aria-label={`Household invite link for ${created.email}`}
              aria-describedby={createdHintId}
            />{" "}
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void copy(created.url)}
            >
              <Copy size={14} /> {copied ? "Copied" : "Copy link"}
            </button>
          </p>
        </div>
      )}

      {error && (
        <p className="warning" role="alert" style={{ margin: 0 }}>
          {error}
        </p>
      )}

      {pending.length > 0 && (
        <ul className="member-list" aria-label="Pending household invites">
          {pending.map((invite) => (
            <li key={invite.id} className="member-row">
              <span className="member-identity">
                <span className="member-name">{invite.email}</span>
                <span className="member-email">
                  {invite.householdName ? `${invite.householdName} · ` : ""}expires{" "}
                  {invite.expiresAt.slice(0, 10)}
                </span>
              </span>
              <button
                type="button"
                className="btn btn-ghost"
                aria-label={`Revoke household invite for ${invite.email}`}
                onClick={() => void revoke(invite.id)}
              >
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
