# AGENTS.md

Instructions for coding agents and contributors working in `BadgerOps/travel-hq`.

## Verification commands (CI parity)

Run all five checks from `.github/workflows/ci.yml` locally before opening or updating a pull request:

```bash
npm run typecheck
npm test
npx vitest run -c vitest.arch.config.ts
npm run test:client
npm run build
```

Convenience scripts:

- `npm run test:all` runs `npm test`, `npx vitest run -c vitest.arch.config.ts`, and `npm run test:client` in order.
- `npm run check:secrets` scans staged git diffs for secrets, forbidden files, and real email addresses.

Do not weaken, skip, or suppress errors from any of these checks.

## Local git hooks

Running `npm install` automatically configures local Husky hooks via the `prepare` script (it exits cleanly without installing hooks when `CI=true` or `.git` is absent, so GitHub Actions and Nix builds are unaffected).

- **`.husky/pre-commit`**:
  1. Runs `npm run check:secrets` against staged changes.
  2. Runs `npx --no-install lint-staged`, which runs `npm run typecheck` and `npx vitest run -c vitest.arch.config.ts` whenever staged files include TypeScript source or test files (`*.{ts,tsx,mts,cts}`).
- **`.husky/pre-push`**:
  1. Runs `npm run typecheck`, `npm run test:all`, and `npm run build`.

**Never bypass git hooks.** Do not pass `--no-verify` / `-n` to `git commit` or `git push`. If a hook fails, fix the underlying issue and re-run.

## Secret hygiene (public repository)

`BadgerOps/travel-hq` is a **public** repository (see `docs/cloudflare-github-setup.md`). Never commit:

- Local secret files (`.dev.vars`, `.dev-secrets/`)
- Private key blocks
- `ENCRYPTION_KEY` values
- Cloudflare API tokens (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_API_KEY`, raw tokens)
- Cloudflare Access AUD tags (`CF_ACCESS_AUD`)
- Real family or personal email addresses (the inbound sender allowlist lives in D1 settings, not in source control)

Only the public app hostname and non-secret configuration belong in `wrangler.toml`. Use synthetic addresses (such as `@example.com`, `*.example`, or `test@local`) in tests, fixtures, and documentation.

## Dependency updates and Nix (`flake.nix`)

Whenever you modify `package.json` or `package-lock.json`, refresh `npmDepsHash` in `flake.nix` so Nix builds stay reproducible:

```bash
nix run nixpkgs#prefetch-npm-deps -- package-lock.json
```

Paste the resulting `sha256-...` hash into `npmDepsHash` in `flake.nix`.
