# Child Matrix — Scraper & Importer

Tools for capturing Russian source content (currently gadalkindom.ru) into the Child Matrix content model, driven by **empirical chart coverage** from the app’s unique-date corpus ([position-possibilities](../../../../app/product-wiki/wiki/chart/position-possibilities.md)).

## Files

| File | Purpose |
| --- | --- |
| `position-calc-map.json` | `positionKey` → `MatrixOfDestiny` calc path (+ coverage mode) |
| `matrixNumbers.mjs` | Local matrix calculator (no app import) |
| `scrape-gadalkindom.mjs` | Single-date scrape → snapshot + interpretation NDJSON |
| `pick-dates.mjs` | Weighted set-cover (rare tuples, social-female when m≠f, soft predictors) |
| `scrape-batch.mjs` | Slow sequential batch scrape (15s+jitter, caps, backoff) |
| `backfill-synth.mjs` | Offline synth for m=f / sky=earth / self-realization clones |
| `coverage.mjs` | Report observed vs scraped; exit 1 if incomplete |
| `import.mjs` | Import NDJSON into Sanity |
| `translate.mjs` | RU→EN on live Sanity `interpretationBlock` docs (app translation endpoint → patch) |
| `data/child-position-possibilities.json` | Generated coverage targets (from app) |

## Full pipeline

```bash
# In app/ — build observed coverage from unique-dates.csv
pnpm child:position-possibilities

# In sanity/main/
npm run cm:pick-dates
npm run cm:scrape-batch          # polite defaults: 15s delay, max 20/run
npm run cm:backfill-synth        # credit collision / nested clones from inventory
npm run cm:coverage              # exit 1 until complete
npm run cm:import:dry            # then cm:import against staging / production

# After docs exist in Sanity (RU filled, EN empty):
# Needs app #1434 live and TRANSLATE_SECRET set, see "Translate" below
npm run cm:translate:dry -- --force   # smoke 3 docs, no write
npm run cm:translate -- --limit 20
npm run cm:translate -- --date 2025-09-25   # only blocks for that birth date
```

### Translate (live Sanity)

Patches existing `interpretationBlock` documents in place — not NDJSON after scrape.

| Flag | Default |
| --- | --- |
| `--dataset` | `production` (via npm scripts) |
| `--limit` | all matching |
| `--delay-ms` | 1500 |
| `--dry` | off |
| `--force` | off (skips docs that already have EN) |
| `--date` | off — when set (`YYYY-MM-DD` or `DD.MM.YYYY`), only translates blocks for that birth date’s calc slots |
| `--id` | off — a single document id |

**Before the first run:** [app #1434](https://github.com/The-Matrix-of-Destiny/app/pull/1434) must be merged and live in production. Until then the endpoint rejects these requests with a 400 and the script stops at the first document.

Each document is sent to the app’s `POST /api/i18n/translate`, which owns the prompt, the model (`googleFlash` in `app/lib/ai/models.ts`) and the AI Gateway key, so usage is billed to the app’s dedicated translations key. The script does not read `AI_GATEWAY_API_KEY` and has no model option.

| Env var | Required | Purpose |
| --- | --- | --- |
| `SANITY_STUDIO_PROJECT_ID` (or `NEXT_PUBLIC_SANITY_PROJECT_ID`) | yes | Sanity project |
| `SANITY_API_TOKEN` (or `SANITY_WRITE_TOKEN`) | yes | Read and patch documents |
| `TRANSLATE_SECRET` | yes | Bearer token for the endpoint; must match `TRANSLATE_SECRET` on the app deployment you call |
| `CM_TRANSLATE_APP_URL` | no | App origin, default `https://app.thematrixofdestiny.com` (`http` only for localhost) |

Variables can also come from `../../app/.env`, `../../app/.env.local` (relative to this repo’s root) or this repo’s `.env`; the shell wins. If the app’s env files hold a development `TRANSLATE_SECRET`, production answers 401, so pass the production one in the shell.

Start with a small dry run. It translates 3 documents and prints a preview without writing to Sanity; the translations are still billed. `--force` includes documents that already have EN.

```bash
SANITY_STUDIO_PROJECT_ID=8j8wjy7o SANITY_API_TOKEN=… TRANSLATE_SECRET=… \
  node scripts/child-matrix/translate.mjs --dry --force --limit 3
```

Timeouts, network errors and 408/429/502/503/504 are tried up to 3 times per document, then that document is reported as failed and the run continues. A wrong secret, a wrong URL or an app without #1434 stops the run. The exit code is 1 if anything failed.

Fills `titleEn`, `bodyEnLiteral`, `bodyEnProduct`, `bulletsEn` and sets `qualityStatus: "translated"` (never auto-publishes).

**On-demand (app):** opening a child profile (`age ≤ 12`) calls GROQ; if a matching block has RU but empty EN, the app generates EN with `googleFlash`, patches Sanity, and logs `[childMatrix][translate] …` to the server console.

### Rate limits (scrape-batch defaults)

| Flag | Default |
| --- | --- |
| `--delay-ms` | 15000 |
| `--jitter-ms` | 5000 |
| `--max-per-run` | 20 |
| `--max-per-hour` | 40 |

On HTTP 429/503: exponential backoff from 60s (3 retries), then skip date.

## Completeness

**Mapped positions** (`calcPath` set): drive scrape planning from **observed** adult-chart tuples only. Do not chase engine-impossible combos.

**Unmapped positions** (`calcPath: null`, currently father/mother talents, parenting guidance, self-realization): **no coverage oracle**. Treat whatever gadalkindom emits as opportunistic fill — do not use `cm:coverage` exit-code as a hard fail for those slots, and do not burn batch quota trying to hit all 22.

Adult `MatrixOfDestiny` paths are a **working approximation** for many gadalkindom sections. [MX-272](https://linear.app/thematrixofdestiny/issue/MX-272) (true children’s 4-anchor calc) may retarget the map later; until then, do not rewrite the pipeline.
