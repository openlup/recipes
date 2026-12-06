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

## `index.json` Auto-Sync on Merge

You do **not** need to hand-edit `index.json`. If you regenerate it locally (`npm run index:sync`) to verify your manifest, that's great; on merge to `main`, the `post-merge-index` GitHub Actions workflow automatically runs `npm run index:sync` and commits any `index.json` update so parallel recipe PRs never conflict on `index.json`.
