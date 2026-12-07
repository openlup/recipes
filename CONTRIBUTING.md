# Contributing to OpenLup Provider Recipes

Thank you for contributing a provider recipe to `openlup/recipes`.

## Developer Certificate of Origin (DCO)

Every commit MUST carry a `Signed-off-by:` trailer certifying that you have the right to submit your contribution under the Apache-2.0 license. Always commit with `--signoff`:

```bash
git commit --signoff -m "feat(payments): add <provider> recipe"
```

## Zero-SDK & Isolation Contract

Every recipe under `<domain>/<provider>/` MUST satisfy the [provider recipe contract](https://github.com/openlup/openlup/blob/main/docs/platform/ARCHITECTURE_AND_EXTENSIONS.md#provider-recipe-contract):

1. **Zero provider SDK dependencies:** Use `fetchImpl` (or a narrow structural client), `node:crypto` (server/tests only), and `@openlup/platform/adapter-kit`.
2. **Zero ambient I/O:** No `process.env`, no `import.meta.env`, no `node:process`, and no ambient `fetch(` in `server/`, `core/`, or `browser/`. Always pass `redirect: "error"` on outbound HTTP calls.
3. **Browser separation:** Never import `node:*` or `../server` inside `browser/`. Declare every browser origin in `browser/csp.json` (strict HTTPS origins only) and set `secret: false` on browser credentials.
4. **Manifest parity & 4-stage proof:** Validate `recipe.json` against `schema/recipe.schema.json` and `@openlup/platform/recipe-guardrails`, and include Stages 1–3 automated tests plus Stage 4 `LIVE_QUALIFICATION.md`.

## 5-Command Author Loop

See [AGENTS.md](AGENTS.md) for the domain orientation matrix and canonical exemplars.

```bash
# 1. Scaffold a new recipe (or copy the domain's canonical exemplar)
npx --no -- openlup recipe scaffold --domain <domain> --provider <provider>

# 2. Strict TypeScript check
npm run typecheck

# 3. Offline Stages 1–3 tests
npx vitest run <domain>/<provider>/tests/

# 4. Deterministic index & SHA-256 digest verification
npm run index:check

# 5. Static isolation guardrails
npm run ast-grep
npm run lint
```

Or run the entire verification suite with:

```bash
npm run verify
```

## `index.json` Auto-Sync & CI Workflows

You do **not** need to hand-edit `index.json`. If you regenerate it locally (`npm run index:sync`) to verify your manifest, that's great; on merge to `main`, `post-merge-index.yml` automatically runs `npm run index:sync` and commits any `index.json` update so parallel recipe PRs never conflict on `index.json`.

Automated workflows in `.github/workflows/`:

- [`pr-recipe-verify.yml`](.github/workflows/pr-recipe-verify.yml): runs `typecheck`, `ast-grep`, `lint`, manifest validation, and affected Vitest suites (or full `npm test` on tooling/config changes) on every PR to `main`.
- [`post-merge-index.yml`](.github/workflows/post-merge-index.yml): regenerates and commits `index.json` after merges to `main`.
- [`rc-exemplar-canary.yml`](.github/workflows/rc-exemplar-canary.yml): tests all 41 recipes against candidate `@openlup/platform` release tags (`repository_dispatch` / `workflow_dispatch`).
- [`nightly-compat-matrix.yml`](.github/workflows/nightly-compat-matrix.yml): runs `npm run verify` nightly against `@openlup/platform@latest` and updates `compatibility-matrix.json`.
- [`upstream-drift-watch.yml`](.github/workflows/upstream-drift-watch.yml): runs `scripts/check-upstream-drift.ts --markdown` weekly to flag upstream provider API drift and catalog freshness.
