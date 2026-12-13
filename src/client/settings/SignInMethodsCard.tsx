import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  EnvelopeSimple,
  Fingerprint,
  GoogleLogo,
  Key,
  LockSimple,
  PencilSimple,
  Plus,
} from "@phosphor-icons/react";
import { ApiError } from "../api/client.js";
import type { PasskeyInfo, SignInMethodsInfo, api as defaultApi } from "../api/client.js";
import { errorMessage } from "../lib/errors.js";
import {
  passkeyErrorMessage,
  startPasskeyRegistration,
  supportsPasskeys,
} from "../lib/webauthn.js";
import "../pages/settings.css";

const MIN_PASSWORD_CHARS = 12;

type AccountApi = Pick<typeof defaultApi, "account">;

function sessionMethodPhrase(
  method: "google" | "password" | "email_code" | "passkey" | null,
): string {
  switch (method) {
    case "google":
      return " with Google";
    case "password":
      return " with a password";
    case "email_code":
      return " with an email link";
    case "passkey":
      return " with a passkey";
    default:
      return "";
  }
}

/**
 * The account's own ways in: Google, passkeys, email magic links/codes,
 * password, and the browsers currently signed in. Per-PERSON, so it lives on
 * the You page beside Notifications, and renders only for Travel HQ's own
 * sign-in (not Cloudflare Access, where credentials belong to the IdP).
 */
export function SignInMethodsCard({ api }: { api: AccountApi }) {
  const [info, setInfo] = useState<SignInMethodsInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const browserSupportsPasskeys = supportsPasskeys();

  const refresh = useCallback(async () => {
    try {
      setInfo(await api.account.signInMethods());
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function run(work: () => Promise<void>, done: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await work();
      setNotice(done);
      await refresh();
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        // User dismissed the passkey prompt silently.
      } else {
        const passkeyFriendly = passkeyErrorMessage(err);
        if (passkeyFriendly) setError(passkeyFriendly);
        else setError(err instanceof ApiError && err.detail ? err.detail : errorMessage(err));
      }
    } finally {
      setBusy(false);
    }
  }

  async function savePassword(input: { currentPassword?: string; newPassword: string }) {
    setBusy(true);
    setError(null);
    setPasswordError(null);
    setNotice(null);
    try {
      await api.account.setPassword(input);
      setEditing(false);
      setNotice("Password saved. Other devices were signed out.");
      await refresh();
    } catch (err) {
      setPasswordError(err instanceof ApiError && err.detail ? err.detail : errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function addPasskey() {
    if (!api.account.passkeyOptions || !api.account.registerPasskey) return;
    await run(async () => {
      const { challengeId, options } = await api.account.passkeyOptions();
      const credential = await startPasskeyRegistration(options);
      await api.account.registerPasskey({ challengeId, credential });
    }, "Passkey added. You can now sign in with Face ID, Touch ID, or your device key.");
  }

  async function savePasskeyRename(e: FormEvent, passkey: PasskeyInfo) {
    e.preventDefault();
    const trimmed = renameDraft.trim();
    if (!trimmed) return;
    await run(async () => {
      await api.account.renamePasskey(passkey.id, trimmed);
      setRenamingId(null);
    }, "Passkey renamed.");
  }

  const passkeys = info?.passkeys?.items ?? [];
  const otherSessions = info?.sessions.filter((s) => !s.current) ?? [];
  const canRemovePassword = Boolean(info?.google.linked || passkeys.length > 0);
  const canRemovePasskey = Boolean(
    info?.google.linked || info?.password.set || passkeys.length > 1,
  );

  return (
    <section className="card settings-form sign-in-methods" aria-labelledby="sign-in-methods-h">
      <h2 id="sign-in-methods-h" className="heading-subsection">
        <Key size={18} style={{ verticalAlign: "-2px" }} aria-hidden="true" /> Sign-in methods
      </h2>
      <p className="text-muted" style={{ margin: 0 }}>
        {info ? (
          <>
            Every method signs in to the same account, <strong>{info.email}</strong>. Keep at least
            one durable method linked.
          </>
        ) : (
          "Loading…"
        )}
      </p>
      {error && (
        <p className="warning" role="alert" style={{ margin: 0 }}>
          {error}
        </p>
      )}
      {notice && (
        <p className="text-muted" role="status" style={{ margin: 0 }}>
          {notice}
        </p>
      )}

      {info && (
        <ul className="method-list">
          {info.google.available && (
            <li className="method-row">
              <GoogleLogo size={22} aria-hidden="true" />
              <div className="method-text">
                <span className="method-name">Google</span>
                <span className="text-muted">
                  {info.google.linked
                    ? `Linked as ${info.email}`
                    : "Not linked. Sign in with Google once to link it."}
                </span>
              </div>
              {info.google.linked && <span className="tag tag-ok">Linked</span>}
            </li>
          )}
          {info.passkeys?.available && (
            <li className="method-row">
              <Fingerprint size={22} aria-hidden="true" />
              <div className="method-text">
                <span className="method-name">Passkeys</span>
                <span className="text-muted">
                  {passkeys.length > 0
                    ? `${passkeys.length} ${passkeys.length === 1 ? "passkey" : "passkeys"} saved · Face ID, Touch ID, or password manager`
                    : browserSupportsPasskeys
                      ? "Sign in in one tap with Face ID, Touch ID, or a security key."
                      : "This browser doesn't support passkeys."}
                </span>
              </div>
              {browserSupportsPasskeys && (
                <button
                  type="button"
                  className={
                    passkeys.length === 0 ? "btn btn-primary btn-sm" : "btn btn-secondary btn-sm"
                  }
                  disabled={busy}
                  onClick={() => void addPasskey()}
                >
                  <Plus size={14} aria-hidden="true" /> Add a passkey
                </button>
              )}
            </li>
          )}
          {info.emailCode?.available && (
            <li className="method-row">
              <EnvelopeSimple size={22} aria-hidden="true" />
              <div className="method-text">
                <span className="method-name">Email link &amp; code</span>
                <span className="text-muted">
                  Sign in anytime with a one-time link or 6-digit code sent to {info.email}.
                </span>
              </div>
              <span className="tag tag-ok">Active</span>
            </li>
          )}
          {info.password.available && (
            <li className="method-row">
              <LockSimple size={22} aria-hidden="true" />
              <div className="method-text">
                <span className="method-name">Password</span>
                <span className="text-muted">
                  {info.password.set
                    ? `Set${info.password.updatedAt ? ` · changed ${new Date(info.password.updatedAt).toLocaleDateString()}` : ""}`
                    : "Not set. Add one to sign in with an email and password."}
                </span>
              </div>
              {!editing && (
                <button
                  type="button"
                  className={
                    info.password.set ? "btn btn-secondary btn-sm" : "btn btn-primary btn-sm"
                  }
                  onClick={() => {
                    setConfirmRemove(null);
                    setPasswordError(null);
                    setEditing(true);
                  }}
                >
                  {info.password.set ? "Change password" : "Set a password"}
                </button>
              )}
              {info.password.set &&
                canRemovePassword &&
                !editing &&
                (confirmRemove === "password" ? (
                  <div className="method-actions">
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={busy}
                      onClick={() => {
                        setConfirmRemove(null);
                        void run(
                          () => api.account.removePassword(),
                          "Password removed. You can still sign in with your other linked methods.",
                        );
                      }}
                    >
                      Confirm remove
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy}
                      onClick={() => setConfirmRemove(null)}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={busy}
                    onClick={() => setConfirmRemove("password")}
                  >
                    Remove
                  </button>
                ))}
            </li>
          )}
        </ul>
      )}

      {info && passkeys.length > 0 && (
        <>
          <h3 className="section-kicker">Saved passkeys</h3>
          <ul className="method-list">
            {passkeys.map((p) => (
              <li key={p.id} className="method-row">
                <Fingerprint size={18} aria-hidden="true" />
                {renamingId === p.id ? (
                  <form
                    className="method-rename-form"
                    onSubmit={(e) => void savePasskeyRename(e, p)}
                  >
                    <label className="sr-only" htmlFor={`passkey-name-${p.id}`}>
                      Passkey name
                    </label>
                    <input
                      id={`passkey-name-${p.id}`}
                      type="text"
                      maxLength={60}
                      required
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                    />
                    <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
                      Save
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setRenamingId(null)}
                    >
                      Cancel
                    </button>
                  </form>
                ) : (
                  <>
                    <div className="method-text">
                      <span className="method-name-row">
                        <span className="method-name">{p.name}</span>
                        {p.backedUp && <span className="tag tag-neutral tag-sm">Synced</span>}
                      </span>
                      <span className="text-muted">
                        Added {new Date(p.createdAt).toLocaleDateString()}
                        {p.lastUsedAt
                          ? ` · last used ${new Date(p.lastUsedAt).toLocaleDateString()}`
                          : " · never used yet"}
                      </span>
                    </div>
                    <div className="method-actions">
                      {confirmRemove === `passkey:${p.id}` ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            disabled={busy}
                            onClick={() => {
                              setConfirmRemove(null);
                              void run(
                                () => api.account.removePasskey(p.id),
                                `Removed passkey "${p.name}".`,
                              );
                            }}
                          >
                            Confirm remove
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={busy}
                            onClick={() => setConfirmRemove(null)}
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={busy}
                            onClick={() => {
                              setConfirmRemove(null);
                              setRenamingId(p.id);
                              setRenameDraft(p.name);
                            }}
                          >
                            <PencilSimple size={13} aria-hidden="true" /> Rename
                          </button>
                          {canRemovePasskey && (
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              disabled={busy}
                              onClick={() => setConfirmRemove(`passkey:${p.id}`)}
                            >
                              Remove
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </>
                )}
              </li>
            ))}
          </ul>
        </>
      )}

      {info && editing && (
        <PasswordForm
          hasPassword={info.password.set}
          busy={busy}
          serverError={passwordError}
          onCancel={() => {
            setPasswordError(null);
            setEditing(false);
          }}
          onSubmit={(input) => void savePassword(input)}
        />
      )}

      {info && info.sessions.length > 0 && (
        <>
          <h3 className="section-kicker">Signed-in devices</h3>
          <ul className="method-list">
            {info.sessions.map((s) => (
              <li key={s.id} className="method-row">
                <div className="method-text">
                  <span>
                    {s.device ?? "Unknown browser"}
                    {s.current ? " · this device" : ""}
                  </span>
                  <span className="text-muted">
                    Signed in {new Date(s.createdAt).toLocaleDateString()}
                    {sessionMethodPhrase(s.method)}
                  </span>
                </div>
                {!s.current && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={busy}
                    onClick={() =>
                      void run(() => api.account.revokeSession(s.id), "Signed out that device.")
                    }
                  >
                    Sign out
                  </button>
                )}
              </li>
            ))}
          </ul>
          {otherSessions.length > 1 && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busy}
              style={{ alignSelf: "flex-start" }}
              onClick={() =>
                void run(() => api.account.signOutOtherSessions(), "Signed out every other device.")
              }
            >
              Sign out all other devices
            </button>
          )}
        </>
      )}
    </section>
  );
}

function PasswordForm({
  hasPassword,
  busy,
  serverError,
  onCancel,
  onSubmit,
}: {
  hasPassword: boolean;
  busy: boolean;
  serverError: string | null;
  onCancel: () => void;
  onSubmit: (input: { currentPassword?: string; newPassword: string }) => void;
}) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const alertMessage = problem ?? serverError;

  function submit(e: FormEvent) {
    e.preventDefault();
    if ([...next].length < MIN_PASSWORD_CHARS) {
      setProblem(`Use at least ${MIN_PASSWORD_CHARS} characters.`);
      return;
    }
    setProblem(null);
    onSubmit(hasPassword ? { currentPassword: current, newPassword: next } : { newPassword: next });
  }

  return (
    <form className="method-form" onSubmit={submit}>
      {hasPassword && (
        <label className="field">
          <span>Current password</span>
          <input
            type="password"
            autoComplete="current-password"
            required
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
          />
        </label>
      )}
      <label className="field">
        <span>New password</span>
        <input
          type="password"
          autoComplete="new-password"
          required
          maxLength={256}
          value={next}
          onChange={(e) => setNext(e.target.value)}
        />
      </label>
      <p className="text-muted method-hint">
        At least {MIN_PASSWORD_CHARS} characters, and not in a known password breach. Saving signs
        out your other devices.
      </p>
      {alertMessage && (
        <p className="warning" role="alert" style={{ margin: 0 }}>
          {alertMessage}
        </p>
      )}
      <div className="method-actions">
        <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
          Save password
        </button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
