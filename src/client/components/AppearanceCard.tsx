import { useRef, useState } from "react";
import { Check, Moon, Sun } from "@phosphor-icons/react";
import { api as defaultApi } from "../api/client.js";
import { errorMessage } from "../lib/errors.js";
import { applyTheme, useTheme } from "../lib/theme.js";
import { THEMES, type ThemeId } from "../../shared/themes.js";

type AccountApi = {
  account?: {
    update: (input: { displayName?: string | null; theme?: ThemeId | null }) => Promise<unknown>;
  };
};

/**
 * Per-user Light / Dark mode selector for Aurora Field, synced to D1 via
 * PATCH /api/account (and cached in localStorage for zero-FOUC boot).
 */
export function AppearanceCard({ api = defaultApi }: { api?: AccountApi }) {
  const activeId = useTheme();
  const [saving, setSaving] = useState(false);
  const [savedName, setSavedName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  async function selectTheme(id: ThemeId, name: string) {
    applyTheme(id);
    setError(null);
    setSavedName(null);

    const update = api.account?.update;
    if (!update) return;

    const seq = ++seqRef.current;
    setSaving(true);
    try {
      await update({ theme: id });
      if (seqRef.current === seq) {
        setSavedName(name);
      }
    } catch (err) {
      if (seqRef.current === seq) {
        setError(errorMessage(err));
      }
    } finally {
      if (seqRef.current === seq) {
        setSaving(false);
      }
    }
  }

  return (
    <section className="card appearance-card" aria-label="Appearance">
      <div className="appearance-head">
        <div>
          <h2 className="heading-section">
            {activeId === "dark" ? <Moon size={17} /> : <Sun size={17} />} Appearance
          </h2>
          <p className="text-muted">
            Switch between Light and Dark mode for Aurora Field. Your choice syncs across all your
            devices.
          </p>
        </div>
      </div>

      {error && (
        <p className="warning appearance-status" role="alert">
          {error}
        </p>
      )}
      {!error && saving && (
        <p className="text-muted appearance-status" role="status">
          Saving appearance…
        </p>
      )}
      {!error && !saving && savedName && (
        <p className="text-muted appearance-status" role="status">
          Saved {savedName} mode to your account.
        </p>
      )}

      {/* biome-ignore lint/a11y/useSemanticElements: non-form ARIA group container */}
      <div className="theme-mode-grid" role="group" aria-label="Appearance mode">
        {THEMES.map((theme) => {
          const selected = theme.id === activeId;
          return (
            <button
              key={theme.id}
              type="button"
              className="theme-swatch-card"
              aria-pressed={selected}
              onClick={() => void selectTheme(theme.id, theme.name)}
            >
              <div
                className="theme-swatch-bar"
                style={{
                  background: `linear-gradient(135deg, ${theme.stops.join(", ")})`,
                }}
              >
                {selected && (
                  <span className="theme-swatch-check" aria-hidden="true">
                    <Check size={11} weight="bold" />
                  </span>
                )}
              </div>
              <div className="theme-swatch-meta">
                {theme.mode === "dark" ? <Moon size={15} /> : <Sun size={15} />}
                <span className="theme-swatch-name">{theme.name}</span>
              </div>
              <span className="theme-swatch-desc">{theme.description}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
