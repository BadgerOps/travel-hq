## Summary

Describe the user-visible problem and the solution.

## Related issues

Closes #

## Testing

List the automated and manual tests run, including whether the testing Worker deploy was approved and checked.

## Checklist

- [ ] I kept this pull request focused and documented user-visible behavior.
- [ ] I added or updated tests for behavior changes.
- [ ] I added user-visible changes under `Unreleased` in `CHANGELOG.md` without bumping the release version.
- [ ] I ran `npm run typecheck`, `npm run test:all`, and `npm run build` (and let local `.husky/` pre-commit and pre-push hooks pass without `--no-verify`).
- [ ] Any new D1 migration is additive and safe to apply before the Worker deploys.
- [ ] `npm run check:secrets` (pre-commit hook) and `npm run check:secrets:ci` (enforced automatically in CI) passed, and I removed credentials, API keys, Cloudflare tokens, Access AUDs, personal travel data, real email addresses, and sensitive logs.
