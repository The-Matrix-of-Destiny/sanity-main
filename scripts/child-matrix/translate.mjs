#!/usr/bin/env node
/**
 * RU → EN for Child Matrix interpretationBlock docs already in Sanity.
 *
 * Queries live documents (default: production), fills:
 *   titleEn, bodyEnLiteral, bodyEnProduct, bulletsEn
 * and sets qualityStatus → "translated".
 *
 * Translates through the app's POST /api/i18n/translate (TRANSLATE_SECRET), which owns the
 * prompt, the model and the AI Gateway key. Needs The-Matrix-of-Destiny/app#1434 live.
 * Patches via Sanity mutate API (SANITY_API_TOKEN or SANITY_WRITE_TOKEN).
 *
 * Usage (from sanity/main, with app env loaded for keys):
 *   SANITY_STUDIO_PROJECT_ID=8j8wjy7o \
 *   SANITY_API_TOKEN=sk... \
 *   TRANSLATE_SECRET=... \
 *     node scripts/child-matrix/translate.mjs \
 *       [--dataset production] [--limit 10] [--delay-ms 1500] \
 *       [--force] [--dry] [--id <docId>] [--date YYYY-MM-DD|DD.MM.YYYY]
 *
 * Optional: CM_TRANSLATE_APP_URL overrides the app origin (default: production).
 */

import {env, exit, argv} from 'node:process'
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {calculateMatrixNumbers, resolveCalcValue} from './matrixNumbers.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/** Load KEY=VALUE from app env files into process.env (no overwrite of existing). */
function loadEnvFiles(files) {
  for (const file of files) {
    if (!fs.existsSync(file)) continue
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const t = line.trim()
      if (!t || t.startsWith('#') || !t.includes('=')) continue
      const i = t.indexOf('=')
      const k = t.slice(0, i).trim()
      let v = t.slice(i + 1).trim()
      if (
        (v.startsWith('"') && v.endsWith('"')) ||
        (v.startsWith("'") && v.endsWith("'"))
      ) {
        v = v.slice(1, -1)
      }
      if (env[k] === undefined) env[k] = v
    }
  }
}

loadEnvFiles([
  path.resolve(__dirname, '../../../../app/.env'),
  path.resolve(__dirname, '../../../../app/.env.local'),
  path.resolve(__dirname, '../../.env'),
])

const DEFAULT_APP_URL = 'https://app.thematrixofdestiny.com'
const TRANSLATE_PATH = '/api/i18n/translate'
const MAX_ATTEMPTS = 3
/** Above the endpoint's 60s limit, so its own timeout response arrives before we abort. */
const REQUEST_TIMEOUT_MS = 70_000
const RETRYABLE_STATUSES = new Set([408, 429, 502, 503, 504])

const positionCalcMap = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'position-calc-map.json'), 'utf8'),
)

/** @param {string} raw */
function normalizeDate(raw) {
  const s = String(raw || '').trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s
  const m = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})$/)
  if (m) {
    const dd = m[1].padStart(2, '0')
    const mm = m[2].padStart(2, '0')
    return `${m[3]}-${mm}-${dd}`
  }
  throw new Error(`Invalid --date "${raw}" (use YYYY-MM-DD or DD.MM.YYYY)`)
}

/**
 * Build set of "sectionKey|positionKey|arcanaNumber" keys for a birth date.
 * @param {string} isoDate YYYY-MM-DD
 * @returns {{ keys: Set<string>, tuples: {sectionKey:string,positionKey:string,arcanaNumber:number}[] }}
 */
function tuplesForDate(isoDate) {
  const numbers = calculateMatrixNumbers(isoDate)
  const tuples = []
  const keys = new Set()
  for (const [positionKey, def] of Object.entries(positionCalcMap.positions || {})) {
    const sectionKey = def.sectionKey
    if (!sectionKey) continue
    const resolved = resolveCalcValue(numbers, def)
    const arcanaList = Array.isArray(resolved)
      ? resolved
      : typeof resolved === 'number'
        ? [resolved]
        : []
    for (const arcanaNumber of arcanaList) {
      if (typeof arcanaNumber !== 'number') continue
      const key = `${sectionKey}|${positionKey}|${arcanaNumber}`
      if (keys.has(key)) continue
      keys.add(key)
      tuples.push({sectionKey, positionKey, arcanaNumber})
    }
  }
  return {keys, tuples, numbers}
}

function parseArgs(args) {
  const out = {
    dataset: env.SANITY_STUDIO_DATASET || env.NEXT_PUBLIC_SANITY_DATASET || 'production',
    limit: 0,
    delayMs: 1500,
    force: false,
    dry: false,
    id: null,
    date: null,
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--dataset') out.dataset = args[++i]
    else if (a === '--limit') out.limit = Number(args[++i]) || 0
    else if (a === '--delay-ms') out.delayMs = Number(args[++i]) || 0
    else if (a === '--force') out.force = true
    else if (a === '--dry') out.dry = true
    else if (a === '--id') out.id = args[++i]
    else if (a === '--date') out.date = args[++i]
    else if (a === '--help' || a === '-h') out.help = true
  }
  return out
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj))
}

/** Extract Portable Text span texts + paths (relative to body root). */
function extractPtSpans(blocks) {
  const strings = []
  const paths = []
  if (!Array.isArray(blocks)) return {strings, paths}

  function walk(node, path) {
    if (node == null) return
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, [...path, i]))
      return
    }
    if (typeof node !== 'object') return
    if (node._type === 'span' && typeof node.text === 'string') {
      strings.push(node.text)
      paths.push([...path, 'text'])
      return
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === '_key' || k === '_type' || k === '_ref') continue
      if (typeof v === 'object') walk(v, [...path, k])
    }
  }

  walk(blocks, [])
  return {strings, paths}
}

function applyPtSpans(blocks, paths, translated) {
  const out = deepClone(blocks || [])
  paths.forEach((path, index) => {
    if (translated[index] === undefined) return
    let cur = out
    for (let i = 0; i < path.length - 1; i++) cur = cur[path[i]]
    cur[path[path.length - 1]] = translated[index]
  })
  return out
}

function needsTranslation(doc, force) {
  if (!doc?.bodyRu?.length && !doc?.titleRu && !(doc?.bulletsRu?.length)) return false
  if (force) return true
  const hasEn =
    Boolean(doc.titleEn) ||
    (Array.isArray(doc.bodyEnProduct) && doc.bodyEnProduct.length > 0) ||
    (Array.isArray(doc.bodyEnLiteral) && doc.bodyEnLiteral.length > 0)
  return !hasEn
}

async function sanityFetch(projectId, dataset, token, query, params = {}) {
  // Child Matrix blocks live as drafts.* — need raw perspective or they are invisible.
  const url = new URL(`https://${projectId}.api.sanity.io/v2024-01-01/data/query/${dataset}`)
  url.searchParams.set('perspective', 'raw')
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({query, params}),
  })
  const json = await res.json()
  if (!res.ok) {
    throw new Error(`Sanity query failed ${res.status}: ${json?.message || JSON.stringify(json)}`)
  }
  return json.result
}

async function sanityPatch(projectId, dataset, token, id, setFields, dry) {
  if (dry) {
    console.error(`  [dry] would patch ${id} → ${Object.keys(setFields).join(', ')}`)
    return
  }
  const res = await fetch(`https://${projectId}.api.sanity.io/v2024-01-01/data/mutate/${dataset}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      mutations: [{patch: {id, set: setFields}}],
    }),
  })
  const json = await res.json()
  if (!res.ok) {
    throw new Error(`Sanity mutate failed ${res.status}: ${json?.message || JSON.stringify(json)}`)
  }
  return json
}

/** A setup problem that every other document would hit too, so the run stops. */
class FatalError extends Error {}

/** @param {string | undefined} raw */
function resolveTranslateEndpoint(raw) {
  let url
  try {
    url = new URL(raw?.trim() || DEFAULT_APP_URL)
  } catch {
    throw new Error(`CM_TRANSLATE_APP_URL is not a valid URL (example: ${DEFAULT_APP_URL}).`)
  }
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal)) {
    throw new Error('CM_TRANSLATE_APP_URL must use https (http is allowed for localhost only).')
  }
  return `${url.origin}${TRANSLATE_PATH}`
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** Short reason from an error response. Platform timeouts and proxies may not send JSON. */
function describeErrorBody(text) {
  const json = parseJson(text)
  if (typeof json?.error !== 'string') {
    return text.replace(/\s+/g, ' ').trim().slice(0, 200) || 'empty response'
  }
  const issues = (Array.isArray(json.issues) ? json.issues : [])
    .slice(0, 3)
    .map((i) => `${(i?.path || []).join('.') || 'childProfile'}: ${i?.message}`)
  return issues.length ? `${json.error} (${issues.join('; ')})` : json.error
}

function isStringArray(value, length) {
  return (
    Array.isArray(value) && value.length === length && value.every((v) => typeof v === 'string')
  )
}

/** Translate one block through the app. Retries only 408/429/502/503/504, timeouts and network errors. */
async function translateChildProfile({endpoint, secret, childProfile}) {
  let lastErr
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    if (attempt > 1) {
      console.error(`    attempt ${attempt - 1}/${MAX_ATTEMPTS} failed: ${lastErr.message}; retrying`)
      await sleep(2000 * (attempt - 1))
    }

    let res
    let text
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({childProfile}),
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      text = await res.text()
    } catch (e) {
      lastErr = new Error(
        e?.name === 'TimeoutError'
          ? `Translate endpoint timed out after ${REQUEST_TIMEOUT_MS / 1000}s`
          : `Translate endpoint unreachable: ${e?.cause?.code || e?.cause?.message || e?.message}`,
      )
      continue
    }

    if (res.ok) {
      const translated = parseJson(text)?.translated
      const spans = childProfile.bodySpans.length
      if (
        typeof translated?.titleEn !== 'string' ||
        !isStringArray(translated.bodyEnLiteralSpans, spans) ||
        !isStringArray(translated.bodyEnProductSpans, spans) ||
        !isStringArray(translated.bulletsEn, childProfile.bulletsRu.length)
      ) {
        throw new Error(`Translate endpoint returned ${res.status} with an unexpected body`)
      }
      return translated
    }

    const reason = describeErrorBody(text)
    const message = `Translate endpoint returned ${res.status}: ${reason}`
    if (res.status === 401) {
      throw new FatalError(`${message}. TRANSLATE_SECRET does not match the one set on ${endpoint}`)
    }
    if (res.status === 400 && reason === 'Missing or invalid messages') {
      throw new FatalError(
        `${message}. This deployment has no childProfile support; The-Matrix-of-Destiny/app#1434 must be live first`,
      )
    }
    if (res.status === 404 || (res.status >= 300 && res.status < 400)) {
      throw new FatalError(`${message}. Check CM_TRANSLATE_APP_URL (using ${endpoint})`)
    }
    if (res.status === 500 && reason === 'TRANSLATE_SECRET not configured') {
      throw new FatalError(`${message} on the app`)
    }
    if (!RETRYABLE_STATUSES.has(res.status)) throw new Error(message)
    lastErr = new Error(message)
  }
  throw new Error(`${lastErr.message} (gave up after ${MAX_ATTEMPTS} attempts)`)
}

const opts = parseArgs(argv.slice(2))
if (opts.help) {
  console.error(`Usage: node scripts/child-matrix/translate.mjs [options]
  --dataset production   Sanity dataset (default: env or production)
  --limit N              Max docs this run (0 = all)
  --delay-ms 1500        Pause between docs
  --force                Re-translate even if EN exists
  --dry                  Query + translate (billed), do not patch
  --id <docId>           Single document
  --date YYYY-MM-DD|DD.MM.YYYY  Only blocks needed for that birth date

Env:
  SANITY_STUDIO_PROJECT_ID   Sanity project
  SANITY_API_TOKEN           Sanity token (or SANITY_WRITE_TOKEN)
  TRANSLATE_SECRET           Must match TRANSLATE_SECRET on the app
  CM_TRANSLATE_APP_URL       App origin (default: ${DEFAULT_APP_URL})
`)
  exit(0)
}

const projectId = env.SANITY_STUDIO_PROJECT_ID || env.NEXT_PUBLIC_SANITY_PROJECT_ID
const token = env.SANITY_API_TOKEN || env.SANITY_WRITE_TOKEN
const secret = env.TRANSLATE_SECRET?.trim()

if (!projectId) {
  console.error('SANITY_STUDIO_PROJECT_ID (or NEXT_PUBLIC_SANITY_PROJECT_ID) is required.')
  exit(1)
}
if (!token) {
  console.error('SANITY_API_TOKEN (or SANITY_WRITE_TOKEN) is required.')
  exit(1)
}
if (!secret) {
  console.error('TRANSLATE_SECRET is required (same value as TRANSLATE_SECRET on the app).')
  exit(1)
}
// fetch() repeats an invalid header value in its error message, which would log the secret.
if (!/^[\x21-\x7e]+$/.test(secret)) {
  console.error('TRANSLATE_SECRET contains whitespace or non-ASCII characters.')
  exit(1)
}

let endpoint
try {
  endpoint = resolveTranslateEndpoint(env.CM_TRANSLATE_APP_URL)
} catch (e) {
  console.error(e.message)
  exit(1)
}

const filterParts = [
  '_type == "interpretationBlock"',
  'experienceKind == "child"',
  'defined(bodyRu) && count(bodyRu) > 0',
]
if (opts.id) {
  filterParts.push('_id == $id')
} else if (!opts.force) {
  filterParts.push(
    '(!defined(titleEn) || titleEn == "") && (!defined(bodyEnProduct) || count(bodyEnProduct) == 0)',
  )
}

const query = `*[${filterParts.join(' && ')}] | order(_updatedAt asc) {
  _id,
  titleRu,
  titleEn,
  bodyRu,
  bodyEnLiteral,
  bodyEnProduct,
  bulletsRu,
  bulletsEn,
  qualityStatus,
  arcanaNumber,
  "sectionKey": section->sectionKey,
  "positionKey": position->positionKey
}`

console.error(
  `[cm:translate] project=${projectId} dataset=${opts.dataset} endpoint=${endpoint} dry=${opts.dry} force=${opts.force}${opts.date ? ` date=${opts.date}` : ''}`,
)

let dateFilter = null
if (opts.date) {
  const iso = normalizeDate(opts.date)
  const {keys, tuples} = tuplesForDate(iso)
  dateFilter = keys
  console.error(`[cm:translate] --date ${iso} → ${tuples.length} slot tuples`)
  for (const t of tuples.slice(0, 12)) {
    console.error(`    ${t.sectionKey}/${t.positionKey} #${t.arcanaNumber}`)
  }
  if (tuples.length > 12) console.error(`    … +${tuples.length - 12} more`)
}

let docs = await sanityFetch(projectId, opts.dataset, token, query, opts.id ? {id: opts.id} : {})
if (!Array.isArray(docs)) docs = docs ? [docs] : []
docs = docs.filter((d) => needsTranslation(d, opts.force))
if (dateFilter) {
  docs = docs.filter((d) =>
    dateFilter.has(`${d.sectionKey}|${d.positionKey}|${d.arcanaNumber}`),
  )
}
if (opts.limit > 0) docs = docs.slice(0, opts.limit)

console.error(`[cm:translate] ${docs.length} document(s) to translate`)

let ok = 0
let failed = 0
let skipped = 0

for (let i = 0; i < docs.length; i++) {
  const doc = docs[i]
  const label = `${i + 1}/${docs.length} ${doc._id}`
  try {
    const {strings: bodySpans, paths} = extractPtSpans(doc.bodyRu)
    if (!doc.titleRu && bodySpans.length === 0 && !(doc.bulletsRu || []).length) {
      console.error(`  skip empty ${doc._id}`)
      skipped++
      continue
    }

    console.error(`  … ${label} (spans=${bodySpans.length} bullets=${(doc.bulletsRu || []).length})`)

    const result = await translateChildProfile({
      endpoint,
      secret,
      childProfile: {
        titleRu: doc.titleRu,
        bodySpans,
        bulletsRu: doc.bulletsRu || [],
        meta: {
          sectionKey: doc.sectionKey,
          positionKey: doc.positionKey,
          arcanaNumber: doc.arcanaNumber,
        },
      },
    })

    const setFields = {
      titleEn: result.titleEn,
      bodyEnLiteral: applyPtSpans(doc.bodyRu, paths, result.bodyEnLiteralSpans),
      bodyEnProduct: applyPtSpans(doc.bodyRu, paths, result.bodyEnProductSpans),
      bulletsEn: result.bulletsEn,
      qualityStatus: 'translated',
    }

    if (opts.dry) {
      console.error(`  [dry] titleEn: ${result.titleEn}`)
      console.error(
        `  [dry] product preview: ${(result.bodyEnProductSpans[0] || '').slice(0, 120)}…`,
      )
      console.error(`  [dry] bulletsEn: ${result.bulletsEn.length}`)
    } else {
      await sanityPatch(projectId, opts.dataset, token, doc._id, setFields, false)
      console.error(`  ✓ patched ${doc._id}`)
    }
    ok++
  } catch (e) {
    failed++
    console.error(`  ✗ ${doc._id}: ${e instanceof Error ? e.message : e}`)
    if (e instanceof FatalError) {
      console.error(`[cm:translate] stopping: ${docs.length - i - 1} document(s) not attempted`)
      break
    }
  }

  if (opts.delayMs > 0 && i < docs.length - 1) await sleep(opts.delayMs)
}

console.error(`[cm:translate] done ok=${ok} failed=${failed} skipped=${skipped}${opts.dry ? ' (dry)' : ''}`)
if (failed > 0) exit(1)
