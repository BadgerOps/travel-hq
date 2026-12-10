# AGENTS.md

Instructions for coding agents and contributors working in `BadgerOps/travel-hq`.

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
- `tests/server/architecture.test.ts` enforces these tenancy, storage, auth, and release-version invariants. Never weaken or bypass it.
- Keep `package.json` `version` in sync with the newest release heading in `CHANGELOG.md`. Put unreleased changes under `## Unreleased`.

## Local verification commands

Run the exact same checks as `.github/workflows/ci.yml` before opening or updating a pull request:

```bash
npm run lint                                # Biome lint (recommended + React 19 hooks)
npm run format:check                        # Biome formatting check (CI strict gate)
npm run check                               # Combined Biome lint + format check
npm run typecheck                           # tsc -b + tsconfig.server.json + tsconfig.test.json
npm test                                    # Server suite (workerd + local D1)
npx vitest run -c vitest.arch.config.ts     # Architecture invariants (Node)
npm run test:client                         # Client suite (Vitest + jsdom)
npm run build                               # Type-check app + Vite production build -> dist/
```

Shortcuts and formatting:

```bash
npm run format                              # Auto-format with Biome
npm run test:all                            # Runs npm test, vitest.arch.config.ts, and test:client
```

## Dependencies and Nix

After modifying `package.json` / `package-lock.json`, refresh `npmDepsHash` in `flake.nix`:

```bash
nix run nixpkgs#prefetch-npm-deps -- package-lock.json
```
