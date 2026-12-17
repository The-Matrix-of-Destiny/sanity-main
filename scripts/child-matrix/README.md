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
| `translate.mjs` | RU→EN on live Sanity `interpretationBlock` docs (Gemini → patch) |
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
npm run cm:translate:dry         # smoke 3 docs, no write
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

Requires `SANITY_API_TOKEN` (or `SANITY_WRITE_TOKEN`) and `AI_GATEWAY_API_KEY`.
Model defaults to app `googleFlash` (`google/gemini-3.1-flash-lite` in `app/lib/ai/models.ts`) via Vercel AI Gateway.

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

## Reference corpus: matrix-destiny.com (English)

The kids report our calculator reproduces exactly (`app/lib/kids/kidChart.ts`). 773 fetched reports (390 dates, both genders) dedupe to **288 texts + 6 section intros**. `reference-map.json` maps each source type to our `positionKey` and the one chart point that keys its text. Every anchor was checked against our calculator in 773 of 773 reports.

| Source type | Our slot | Text keyed by | Arcana |
| --- | --- | --- | --- |
| 1 Characterization | `outer-character` | day | 1–22 |
| 2 Recommendations for parents | `parent-tips` | day | 1–22 |
| 3 Child in communication | `communication` | centre | 16 |
| 4 Raising a child | `raising` | day | 1–22 |
| 5 Ancestral lessons | `ancestral-line` | fatherTop / motherTop | 2–22 |
| 7 Talents from birth | `personal-talents` | month | 1–12 |
| 8 / 9 Female / male line talents | `mother-` / `father-line-talents` | motherTop / fatherTop | 3–22 / 2–22 |
| 10 Hobbies | `hobbies` | month | 1–12 |
| 11 Profession | `profession` | profession | 3–22 |
| 12 Important for success | `success` | channel | 3–22 |
| 13 The purpose (one library) | all six purpose slots | sky, socialMale | 3–22 |
| 15 Fears and blocks | `fears` | bottom | 3–22 |
| 18 Forecast | `forecast` | the age point | 3–22 |

There is no source text for `sky-character` or `spiritual-main`. Girl/boy pairs exist for arcana 3 and 4 in types 1, 2, 4, 5, 8, 9, 13, 15 and 18, and for 18 and 19 in fears. That matches our gendered blocks one-to-one.

**Rule:** this is someone else's product copy. It goes into the read-only `referenceEn` / `referenceSource` fields as a brief for editors and for the rewrite step. It never goes into `bodyEnProduct`, and it is never committed to git: the extracted corpus lives in the gitignored `out/child-matrix/reference/` folder.

```bash
# Reads ~/child-charts (override with --dir), reads Sanity, prints the plan, writes out/child-matrix/reference/
pnpm cm:reference:dry
pnpm cm:reference            # patches referenceEn + referenceSource on the matched blocks (drafts and published)
```

Testing only: `--apply --product` also overwrites `bodyEnProduct` and clears `bulletsEn`, on drafts only. It first saves the current docs to `backups/child-matrix-before-reference-<time>.json`; put them back with `--restore <that file>`. Applied to production drafts on 2026-12-17 (399 blocks) so the kids page can be tested; production never reads drafts.

Needs `SANITY_STUDIO_PROJECT_ID`, `SANITY_STUDIO_DATASET` and `SANITY_WRITE_TOKEN` (the dry run accepts `SANITY_API_TOKEN`; reading drafts needs a token either way).

Last dry run (production, 2026-12-17): 399 patches, 0 real gaps. `social-result` 13 has no block because our calculator never produces it there. `social-female` 10 and 11 each have two drafts (`…social-female.10` and `…social-purpose-social-female-10`): delete the dotted ones.

## Completeness

**Mapped positions** (`calcPath` set): drive scrape planning from **observed** adult-chart tuples only. Do not chase engine-impossible combos.

**Unmapped positions** (`calcPath: null`, currently father/mother talents, parenting guidance, self-realization): **no coverage oracle**. Treat whatever gadalkindom emits as opportunistic fill — do not use `cm:coverage` exit-code as a hard fail for those slots, and do not burn batch quota trying to hit all 22.

Adult `MatrixOfDestiny` paths are a **working approximation** for many gadalkindom sections. [MX-272](https://linear.app/thematrixofdestiny/issue/MX-272) (true children’s 4-anchor calc) may retarget the map later; until then, do not rewrite the pipeline.
