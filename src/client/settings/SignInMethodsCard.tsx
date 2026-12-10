import { useCallback, useEffect, useState, type FormEvent } from "react";
import { GoogleLogo, Key, LockSimple } from "@phosphor-icons/react";
import { ApiError } from "../api/client.js";
import type { SignInMethodsInfo, api as defaultApi } from "../api/client.js";
import { errorMessage } from "../lib/errors.js";
import "../pages/settings.css";

const MIN_PASSWORD_CHARS = 12;

type AccountApi = Pick<typeof defaultApi, "account">;

/**
 * The account's own ways in (Option A): Google, a password, and the browsers
 * currently signed in. Per-PERSON, so it lives on the You page beside
 * Notifications, and renders only for Travel HQ's own sign-in (not Cloudflare
 * Access, where credentials belong to the identity provider).
 */
export function SignInMethodsCard({ api }: { api: AccountApi }) {
  const [info, setInfo] = useState<SignInMethodsInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);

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
      setError(err instanceof ApiError && err.detail ? err.detail : errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const otherSessions = info?.sessions.filter((s) => !s.current) ?? [];

  return (
    <section className="card settings-form sign-in-methods" aria-labelledby="sign-in-methods-h">
      <h4 id="sign-in-methods-h">
        <Key size={18} style={{ verticalAlign: "-2px" }} /> Sign-in methods
      </h4>
      <p className="text-muted" style={{ margin: 0 }}>
        {info ? (
          <>
            Every method signs in to the same account, <strong>{info.email}</strong>. Keep at least one.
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
                  {info.google.linked ? `Linked as ${info.email}` : "Not linked. Sign in with Google once to link it."}
                </span>
              </div>
              {info.google.linked && <span className="tag tag-ok">Linked</span>}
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
                    : "Not set. Add one to sign in without Google."}
                </span>
              </div>
              {!editing && (
                <button
                  type="button"
                  className={info.password.set ? "btn btn-secondary btn-sm" : "btn btn-primary btn-sm"}
                  onClick={() => setEditing(true)}
                >
                  {info.password.set ? "Change password" : "Set a password"}
                </button>
              )}
              {info.password.set && info.google.linked && !editing && (
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  disabled={busy}
                  onClick={() => void run(() => api.account.removePassword(), "Password removed. Sign in with Google from now on.")}
                >
                  Remove
                </button>
              )}
            </li>
          )}
        </ul>
      )}

      {info && editing && (
        <PasswordForm
          hasPassword={info.password.set}
          busy={busy}
          onCancel={() => setEditing(false)}
          onSubmit={(input) =>
            run(async () => {
              await api.account.setPassword(input);
              setEditing(false);
            }, "Password saved. Other devices were signed out.")
          }
        />
      )}

      {info && info.sessions.length > 0 && (
        <>
          <h6 className="section-kicker">Signed-in devices</h6>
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
                    {s.method === "google" ? " with Google" : s.method === "password" ? " with a password" : ""}
                  </span>
                </div>
                {!s.current && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={busy}
                    onClick={() => void run(() => api.account.revokeSession(s.id), "Signed out that device.")}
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
              onClick={() => void run(() => api.account.signOutOtherSessions(), "Signed out every other device.")}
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
  onCancel,
  onSubmit,
}: {
  hasPassword: boolean;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (input: { currentPassword?: string; newPassword: string }) => void;
}) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [problem, setProblem] = useState<string | null>(null);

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
      <p className="text-muted" style={{ margin: 0, fontSize: 13 }}>
        At least {MIN_PASSWORD_CHARS} characters, and not in a known password breach. Saving signs out your other devices.
      </p>
      {problem && (
        <p className="warning" role="alert" style={{ margin: 0 }}>
          {problem}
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
