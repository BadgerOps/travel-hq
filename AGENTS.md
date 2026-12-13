# AGENTS.md

Instructions for coding agents and contributors working in `TravelHQ/travel-hq`.

## Stack and layout

- **Runtime:** Single Cloudflare Worker (`src/server/worker.ts`) running Hono (`src/server/index.ts`) and D1 (SQL migrations in `migrations/`).
- **Frontend:** React 19 + `wouter` + Vite 8 (`src/client/`), built to `dist/` and served as Worker static assets.
- **Shared types:** `src/shared/`.
- **Service worker:** `public/sw.js` (note: `tests/server/architecture.test.ts` asserts specific bypass substrings in `public/sw.js`).
- **Tests:**
  - `tests/server/` — Cloudflare Workers pool suite (`vitest.config.ts`) and Node architecture suite (`vitest.arch.config.ts`).
  - `tests/client/` — jsdom React Testing Library suite (`vitest.client.config.ts`).

## Architecture invariants

- All raw SQL (`db.prepare(...)` / `db.exec(...)`) is confined to `src/server/repos/` and `src/server/auth.ts`. Never query D1 directly from routes or other modules.
- All R2 bucket member access is confined to `src/server/storage/`. Use `TenantBlobStore` instead of accessing `R2Bucket` directly.
- `wrangler.test.toml` must stay in parity with top-level `wrangler.toml` (`compatibility_date`, `compatibility_flags`, and locally emulated D1/R2 bindings) while excluding remote-only `[ai]` and `send_email`.
- `tests/server/architecture.test.ts` enforces these tenancy, storage, auth, Wrangler config parity, and release-version invariants. Never weaken or bypass it.
- Keep `package.json` `version` in sync with the newest release heading in `CHANGELOG.md`. Put unreleased changes under `## Unreleased`.

## Local verification commands

Run the exact same checks as `.github/workflows/ci.yml` before opening or updating a pull request:

```bash
npm run check:secrets:ci                    # Scans origin/master...HEAD and tracked paths (matches CI)
npm run lint                                # Biome lint (recommended + React 19 hooks)
npm run format:check                        # Biome formatting check (CI strict gate)
npm run check                               # Combined Biome lint + format check
npm run typecheck                           # tsc -b + tsconfig.server.json + tsconfig.test.json
npm test                                    # Server suite (workerd + local D1)
npx vitest run -c vitest.arch.config.ts     # Architecture invariants (Node)
npm run test:client                         # Client suite (Vitest + jsdom)
npm run build                               # Type-check app + Vite production build -> dist/
nix flake check --no-build                  # Flake evaluation check (matches CI nix-check)
nix develop --command prefetch-npm-deps package-lock.json  # Verify/refresh flake.nix npmDepsHash
```

Shortcuts and formatting:

```bash
npm run format                              # Auto-format with Biome
npm run test:all                            # Runs npm test, vitest.arch.config.ts, and test:client
npm run check:secrets                       # Scans staged git diffs for secrets, forbidden files, and real emails
```

Do not weaken, skip, or suppress errors from any of these checks.

## Local git hooks

Running `npm install` automatically configures local Husky hooks via the `prepare` script (it exits cleanly without installing hooks when `CI=true` or `.git` is absent, so GitHub Actions and Nix builds are unaffected).

- **`.husky/pre-commit`**:
  1. Runs `npm run check:secrets` against staged changes.
  2. Runs `npx --no-install lint-staged`, which runs `npm run typecheck` and `npx vitest run -c vitest.arch.config.ts` whenever staged files include TypeScript source or test files (`*.{ts,tsx,mts,cts}`), and runs `npx vitest run -c vitest.arch.config.ts` whenever staged files include Wrangler configs (`wrangler*.toml`), `flake.nix`, or `package.json`.
- **`.husky/pre-push`**:
  1. Runs `npm run typecheck`, `npm run test:all`, and `npm run build`.

**Never bypass git hooks.** Do not pass `--no-verify` / `-n` to `git commit` or `git push`. If a hook fails, fix the underlying issue and re-run.

## Secret hygiene (public repository)

`TravelHQ/travel-hq` is a **public** repository (see `docs/cloudflare-github-setup.md`). Never commit:

- Local secret files (`.dev.vars`, `.dev-secrets/`)
- Private key blocks
- `ENCRYPTION_KEY` values
- Cloudflare API tokens (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_API_KEY`, raw tokens)
- Cloudflare Access AUD tags (`CF_ACCESS_AUD`)
- Real family or personal email addresses (the inbound sender allowlist lives in D1 settings, not in source control)

Only the public app hostname and non-secret configuration belong in `wrangler.toml`. Use synthetic addresses (such as `@example.com`, `*.example`, or `test@local`) in tests, fixtures, and documentation.

## Dependencies and Nix

After modifying `package.json` / `package-lock.json`, refresh `npmDepsHash` in `flake.nix` using the pinned `prefetch-npm-deps` from the dev shell and verify flake and architecture parity:

```bash
nix develop --command prefetch-npm-deps package-lock.json
nix flake check --no-build
npx vitest run -c vitest.arch.config.ts
```

Paste the resulting `sha256-...` hash into `npmDepsHash` in `flake.nix`. CI (`nix-check` in `.github/workflows/ci.yml`) automatically verifies `nix flake check --no-build` and `npmDepsHash` parity on every PR and push to `master`.
