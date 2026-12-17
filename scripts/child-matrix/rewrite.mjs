#!/usr/bin/env node
/**
 * Writes our own Child Matrix copy: one reading per slot × arcana, grounded in our adult
 * `arcana` documents and the rules in app/docs/kids-matrix/VOICE.md.
 *
 * For every interpretationBlock of that slot × arcana (draft or published, any gender) it sets
 *   summaryEn, strengthsEn, watchForEn, supportEn   — the tabbed reading
 *   bodyEnProduct (same content as one Portable Text array), bulletsEn = [] — what today's page shows
 *   titleEn, qualityStatus = "raw"
 * Generated readings are cached in out/child-matrix/rewrite/ (re-runs skip the model; --force regenerates).
 * Every patched document is backed up first to backups/ (gitignored); --restore <file> puts them back.
 *
 * Usage (from sanity/kids-calc):
 *   SANITY_WRITE_TOKEN=sk... node scripts/child-matrix/rewrite.mjs [--dry] [--slot fears] [--arcana 7,9]
 *     [--force] [--concurrency 4] [--model anthropic/claude-sonnet-5] [--publish]
 *   SANITY_WRITE_TOKEN=sk... node scripts/child-matrix/rewrite.mjs --restore backups/<file>.json
 */

import {env, exit, argv} from 'node:process'
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '../..')
const APP = path.resolve(ROOT, '../../app')

for (const file of [path.join(APP, '.env'), path.join(APP, '.env.local'), path.join(ROOT, '.env')]) {
  if (!fs.existsSync(file)) continue
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
    if (m && env[m[1]] === undefined) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2')
  }
}

/** Mirrors app/lib/ai/models.ts `claudeSonnet`. */
const DEFAULT_MODEL = 'anthropic/claude-sonnet-5'
const AI_GATEWAY_URL = 'https://ai-gateway.vercel.sh/v1/chat/completions'
const API = 'v2024-01-01'
const VOICE = fs.readFileSync(path.join(APP, 'docs/kids-matrix/VOICE.md'), 'utf8')
const CACHE_DIR = path.join(ROOT, 'out/child-matrix/rewrite')
const CORPUS_DIR = env.CM_CORPUS_DIR || path.join(env.HOME || '', 'child-charts')
const BACKUP_DIR = path.join(ROOT, 'backups')

const ARCANA_NAMES = {
  1: 'The Magician', 2: 'The High Priestess', 3: 'The Empress', 4: 'The Emperor', 5: 'The Hierophant',
  6: 'The Lovers', 7: 'The Chariot', 8: 'Justice', 9: 'The Hermit', 10: 'Wheel of Fortune',
  11: 'Strength', 12: 'The Hanged Man', 13: 'Death', 14: 'Temperance', 15: 'The Devil', 16: 'The Tower',
  17: 'The Star', 18: 'The Moon', 19: 'The Sun', 20: 'Judgement', 21: 'The World', 22: 'The Fool',
}

const CORE = ['patternName', 'gift', 'shadow', 'characteristicsSummary', 'positiveAspectSummary', 'negativeAspectSummary', 'workingOnNegativesSummary']

/** Each slot: what the reading answers (VOICE.md "Slots") and which adult arcana fields ground it. */
const SLOTS = {
  'outer-character': {label: 'Character', ground: [...CORE, 'recommendationsSummary']},
  'sky-character': {label: 'Inner world', ground: [...CORE, 'recommendationsSummary']},
  'personal-talents': {
    label: 'Gifts and play',
    ground: ['patternName', 'gift', 'positiveAspectSummary', 'talents.talents'],
    list: {label: 'Hobbies to try', sources: ['hobbies', 'talents']},
  },
  'ancestral-line': {
    label: 'Family patterns',
    ground: ['patternName', 'fatherLine.spiritual', 'fatherLine.spiritualTalent', 'motherLine.spiritual', 'motherLine.spiritualTalent', 'fatherLine.workingNote'],
    note: 'The same text is used for the father\'s and the mother\'s line, so do not name either parent. Describe a strength the family tends to pass on and a family habit to soften, never what ancestors did.',
  },
  profession: {
    label: 'Future work',
    ground: ['patternName', 'gift', 'moneyLine.descriptionSummary', 'moneyLine.recommendedJobs', 'moneyLine.sourcesOfFinancialEnergy'],
    list: {label: 'Careers to explore', sources: ['profession']},
  },
  'personal-result': {
    label: 'Personal purpose',
    ground: ['patternName', 'purpose.characterists', 'purpose.tasks', 'purpose.before40'],
    list: {label: 'Careers to explore', sources: ['purpose', 'profession']},
  },
  'social-result': {
    label: 'Social purpose',
    ground: ['patternName', 'gift', 'purpose.after40', 'mission'],
    list: {label: 'Careers to explore', sources: ['purpose', 'profession']},
  },
  fears: {
    label: 'What worries them',
    ground: ['patternName', 'shadow', 'negativeAspectSummary', 'workingOnNegativesSummary', 'conversionShadow'],
    note: 'Strengths here are the inner resources that carry your child through worry, not their general character (another reading covers that).',
  },
}

/**
 * Concrete hobby and job ideas per arcana from the reference reports in CM_CORPUS_DIR
 * (one folder per birthdate, response-m/f.json). Its blocks run several arcana together as
 * "(N) text", so text is split on those markers; the text before the first marker is the
 * block's own arcana. Only used to pick ideas: the model is told never to reuse its sentences.
 */
function loadCorpusIdeas(dir) {
  const titles = {
    Hobbies: 'hobbies',
    'Talents from birth': 'talents',
    'Line of activity, future profession options': 'profession',
    '': 'purpose',
  }
  const ideas = {}
  if (!fs.existsSync(dir)) return ideas
  for (const folder of fs.readdirSync(dir)) {
    for (const file of ['response-m.json', 'response-f.json']) {
      const p = path.join(dir, folder, file)
      if (!fs.existsSync(p)) continue
      let data
      try {
        data = JSON.parse(fs.readFileSync(p, 'utf8'))
      } catch {
        continue
      }
      for (const section of data.data || []) {
        for (const b of section.blocks || []) {
          const kind = titles[b.title]
          if (kind === undefined || b.type === 'info') continue
          const parts = String(b.content || '').replace(/<[^>]+>/g, ' ').split(/\((\d{1,2})\)\s*/)
          const own = Number(String(b.combination || '').split(',')[0])
          ideas[kind] ??= {}
          if (parts[0].trim() && own) ideas[kind][own] ??= parts[0].trim()
          for (let i = 1; i < parts.length - 1; i += 2) ideas[kind][Number(parts[i])] ??= parts[i + 1].trim()
        }
      }
    }
  }
  return ideas
}

const BANNED = [
  /\bsuicid/i, /\bself-harm/i, /\bdeath of\b/i, /\bdie[sd]?\b/i, /\binjur/i, /\billness/i, /\bdisease/i, /\bdisabilit/i,
  /\baddict/i, /\balcohol/i, /\bdrugs?\b/i, /\babus/i, /\bcrim(e|inal)/i, /\bdivorc/i, /\bviolen/i, /\beating disorder/i,
  /\bdepress/i, /\bphobi/i, /\bdisorder/i, /\bdiagnos/i, /\bmagic/i, /\bspells?\b/i, /\bcurse/i, /\bdark side/i, /\boccult/i,
  /\bkarma/i, /\bfeminin/i, /\bmasculin/i, /\bdolls?\b/i, /\bkids?\b/i, /\bbab(y|ies)\b/i, /\bheirs?\b/i, /\byoungster/i,
  /\bcards?\b/i, /\btrauma/i, /\bancestors? (were|was|did|had)\b/i,
]

function parseArgs(args) {
  const o = {dry: false, force: false, publish: false, slots: null, arcana: null, concurrency: 4, model: env.CM_REWRITE_MODEL || DEFAULT_MODEL, dataset: 'production'}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--dry') o.dry = true
    else if (a === '--force') o.force = true
    else if (a === '--long') o.long = true
    else if (a === '--publish') o.publish = true
    else if (a === '--slot') o.slots = args[++i].split(',')
    else if (a === '--arcana') o.arcana = args[++i].split(',').map(Number)
    else if (a === '--concurrency') o.concurrency = Number(args[++i]) || 1
    else if (a === '--model') o.model = args[++i]
    else if (a === '--dataset') o.dataset = args[++i]
    else if (a === '--restore') o.restore = args[++i]
  }
  return o
}

const opts = parseArgs(argv.slice(2))
const projectId = env.SANITY_STUDIO_PROJECT_ID || env.NEXT_PUBLIC_SANITY_PROJECT_ID || '8j8wjy7o'
const token = env.SANITY_WRITE_TOKEN || env.SANITY_API_TOKEN
const apiKey = env.AI_GATEWAY_API_KEY
if (!token) throw new Error('SANITY_WRITE_TOKEN is required.')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function query(q, params = {}) {
  const url = new URL(`https://${projectId}.api.sanity.io/${API}/data/query/${opts.dataset}`)
  url.searchParams.set('perspective', 'raw')
  const res = await fetch(url, {method: 'POST', headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'}, body: JSON.stringify({query: q, params})})
  const json = await res.json()
  if (!res.ok) throw new Error(`Sanity query ${res.status}: ${json?.message || JSON.stringify(json)}`)
  return json.result
}

async function mutate(mutations) {
  const res = await fetch(`https://${projectId}.api.sanity.io/${API}/data/mutate/${opts.dataset}`, {
    method: 'POST',
    headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
    body: JSON.stringify({mutations}),
  })
  const json = await res.json()
  if (!res.ok) throw new Error(`Sanity mutate ${res.status}: ${json?.error?.description || json?.message || JSON.stringify(json)}`)
  return json
}

if (opts.restore) {
  const docs = JSON.parse(fs.readFileSync(opts.restore, 'utf8'))
  for (let i = 0; i < docs.length; i += 50) await mutate(docs.slice(i, i + 50).map((d) => ({createOrReplace: d})))
  console.error(`[cm:rewrite] restored ${docs.length} documents from ${opts.restore}`)
  exit(0)
}
if (!apiKey) throw new Error('AI_GATEWAY_API_KEY is required.')

const ptText = (v) =>
  Array.isArray(v)
    ? v.map((b) => (b?.children || []).map((s) => s.text || '').join('')).filter(Boolean).join('\n')
    : typeof v === 'string' ? v : ''
const pick = (doc, dotted) => ptText(dotted.split('.').reduce((o, k) => o?.[k], doc))
const words = (s) => s.split(/\s+/).filter(Boolean).length

/** Returns a list of problems; empty means the reading follows VOICE.md. */
const FORMAT = opts.long
  ? {paras: [3, 4], summary: [220, 340], bullet: 45, lists: {strengths: [4, 5], watchFor: [3, 4], support: [5, 6]}}
  : {paras: [1, 2], summary: [50, 110], bullet: 28, lists: {strengths: [3, 4], watchFor: [2, 3], support: [3, 4]}}

function validate(r, listLabel) {
  const errors = []
  const paras = String(r.summary || '').split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)
  const summaryWords = words(paras.join(' '))
  if (paras.length < FORMAT.paras[0] || paras.length > FORMAT.paras[1]) errors.push(`summary must be ${FORMAT.paras.join('–')} paragraphs (got ${paras.length})`)
  if (summaryWords < FORMAT.summary[0] || summaryWords > FORMAT.summary[1]) errors.push(`summary must be ${FORMAT.summary.join('–')} words (got ${summaryWords})`)
  for (const [k, [min, max]] of Object.entries(FORMAT.lists)) {
    const list = Array.isArray(r[k]) ? r[k] : []
    if (list.length < min || list.length > max) errors.push(`${k} needs ${min}–${max} bullets (got ${list.length})`)
    for (const b of list) {
      const m = String(b).match(/^([^:]{2,30}):\s+(.+)$/)
      if (!m) errors.push(`${k} bullet is not "Label: sentence": ${b}`)
      else if (m[1] !== listLabel && words(m[2]) > FORMAT.bullet) errors.push(`${k} bullet text over ${FORMAT.bullet} words: ${b}`)
    }
  }
  if (listLabel) {
    const item = (r.support || []).find((b) => String(b).startsWith(`${listLabel}:`))
    const count = item ? item.slice(listLabel.length + 1).split(/,|\band\b/).filter((s) => s.trim()).length : 0
    if (!item) errors.push(`support must include a "${listLabel}: a, b, c, d" bullet`)
    else if (count < 4 || count > 7) errors.push(`"${listLabel}" must list 4–6 concrete items (got ${count})`)
  }
  const all = [r.summary, ...(r.strengths || []), ...(r.watchFor || []), ...(r.support || [])].join('\n')
  for (const re of BANNED) {
    const hit = all.match(re)
    if (hit && !(re.source.includes('die') && /Death/.test(hit[0]))) errors.push(`banned word "${hit[0]}"`)
  }
  return errors
}

async function generate(slotKey, arcana, adult) {
  const slot = SLOTS[slotKey]
  const name = ARCANA_NAMES[arcana]
  const grounding = Object.fromEntries(slot.ground.map((f) => [f, pick(adult, f)]).filter(([, v]) => v))
  const ideas = slot.list ? slot.list.sources.map((s) => CORPUS[s]?.[arcana]).filter(Boolean).join('\n\n') : ''
  const shape = `{"summary": string (Who they are, ${FORMAT.paras.join('–')} paragraphs separated by a blank line), "strengths": string[], "watchFor": string[], "support": string[]}`
  const system = `You write parent-facing readings for The Matrix of Destiny kids report. Follow these rules exactly:\n\n${VOICE}\n\nRespond with one JSON object only, no markdown: ${shape}`
  const user = [
    `Slot: ${slotKey} (${slot.label})`,
    `Arcana ${arcana}, ${name}.`,
    slot.note || '',
    opts.long
      ? 'LONG FORMAT (overrides the VOICE.md length table): summary 3–4 paragraphs, 250–320 words, showing how this energy looks at home, at school and in play, with one everyday scene. Strengths 4–5 bullets, watch for 3–4, how to help 5–6; each bullet is "Label: " then one or two sentences, under 40 words. Same voice and never-write list.'
      : '',
    'Ground the reading in this meaning of the arcana from our adult chart (it addresses adults; translate it to a child and a parent, keep only what fits a child):',
    JSON.stringify(grounding, null, 1),
    slot.list
      ? `One "How to help" bullet must be "${slot.list.label}: " followed by 4–6 concrete, comma-separated ${slot.list.label === 'Hobbies to try' ? 'activities, classes or hobbies' : 'jobs or career fields'}. Take them from the ideas in this reference report for the same arcana; name the items only and never reuse its sentences, claims or tone. Skip anything on the never-write list.\nReference report:\n${ideas || '(none for this arcana; use the adult meaning above)'}`
      : '',
  ].filter(Boolean).join('\n')

  let messages = [{role: 'system', content: system}, {role: 'user', content: user}]
  let last
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(AI_GATEWAY_URL, {
      method: 'POST',
      headers: {Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json'},
      body: JSON.stringify({model: opts.model, temperature: 0.6, messages}),
    })
    const json = await res.json()
    if (!res.ok) {
      last = new Error(`AI Gateway ${res.status}: ${json?.error?.message || JSON.stringify(json)}`)
      await sleep(3000 * (attempt + 1))
      continue
    }
    let text = json.choices?.[0]?.message?.content || ''
    text = (text.match(/```(?:json)?\s*([\s\S]*?)```/)?.[1] ?? text).trim()
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      last = new Error('reply was not JSON')
      messages = [...messages, {role: 'assistant', content: text}, {role: 'user', content: 'That was not valid JSON. Reply with the JSON object only.'}]
      continue
    }
    const errors = validate(parsed, slot.list?.label)
    if (!errors.length) return {summary: parsed.summary, strengths: parsed.strengths, watchFor: parsed.watchFor, support: parsed.support}
    last = new Error(errors.join('; '))
    messages = [...messages, {role: 'assistant', content: text}, {role: 'user', content: `Fix these and reply with the full JSON again: ${errors.join('; ')}`}]
  }
  throw last
}

let keyN = 0
const k = () => `k${(keyN++).toString(36)}`
const block = (text, style = 'normal', listItem) => {
  const cut = listItem ? text.indexOf(':') : -1
  const children = cut > 0
    ? [{_type: 'span', _key: k(), text: text.slice(0, cut + 1), marks: ['strong']}, {_type: 'span', _key: k(), text: text.slice(cut + 1), marks: []}]
    : [{_type: 'span', _key: k(), text, marks: []}]
  return {_type: 'block', _key: k(), style, markDefs: [], ...(listItem ? {listItem: 'bullet', level: 1} : {}), children}
}

/** One Portable Text array for today's single-tab page: summary, then each list under its heading. */
function toFields(r, slotKey, arcana) {
  const summaryEn = r.summary.split(/\n\s*\n/).map((p) => block(p.trim()))
  const groups = [['Strengths', r.strengths], ['Watch for', r.watchFor], ['How to help', r.support]]
  const bodyEnProduct = [...summaryEn, ...groups.flatMap(([h, list]) => [block(h, 'h4'), ...list.map((b) => block(b, 'normal', true))])]
  return {
    titleEn: `Arcana ${arcana} — ${ARCANA_NAMES[arcana]}`,
    summaryEn,
    strengthsEn: r.strengths,
    watchForEn: r.watchFor,
    supportEn: r.support,
    bodyEnProduct,
    bulletsEn: [],
    qualityStatus: 'raw',
  }
}

// ---- run ----
const CORPUS = loadCorpusIdeas(CORPUS_DIR)
const slotKeys = (opts.slots || Object.keys(SLOTS)).filter((s) => SLOTS[s] || console.error(`unknown slot ${s}`))
const blocks = await query(
  `*[_type == "interpretationBlock" && experienceKind == "child" && position->positionKey in $slots]`,
  {slots: slotKeys},
)
const adult = Object.fromEntries((await query(`*[_type == "arcana" && !(_id in path("drafts.**"))]`)).map((a) => [Number(a.number?.current), a]))

const groups = new Map()
const posKeys = Object.fromEntries(
  (await query(`*[_type == "matrixPosition" && positionKey in $slots]{_id, positionKey}`, {slots: slotKeys})).map((p) => [p._id, p.positionKey]),
)
for (const b of blocks) {
  const slotKey = posKeys[b.position?._ref] || posKeys[b.position?._ref?.replace(/^drafts\./, '')]
  if (!slotKey || !b.arcanaNumber) continue
  if (opts.arcana && !opts.arcana.includes(b.arcanaNumber)) continue
  const key = `${slotKey}:${b.arcanaNumber}`
  if (!groups.has(key)) groups.set(key, [])
  groups.get(key).push(b)
}

console.error(`[cm:rewrite] model=${opts.model} dry=${opts.dry} slots=${slotKeys.join(',')} readings=${groups.size} documents=${[...groups.values()].flat().length}`)
fs.mkdirSync(CACHE_DIR, {recursive: true})
fs.mkdirSync(BACKUP_DIR, {recursive: true})

const backupFile = path.join(BACKUP_DIR, `child-matrix-before-rewrite-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
if (!opts.dry) fs.writeFileSync(backupFile, JSON.stringify([...groups.values()].flat(), null, 1))

const queue = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b, 'en', {numeric: true}))
let ok = 0
let failed = 0
async function worker() {
  while (queue.length) {
    const [key, docs] = queue.shift()
    const [slotKey, arcanaStr] = key.split(':')
    const arcana = Number(arcanaStr)
    const cacheFile = path.join(CACHE_DIR, `${slotKey}-${arcana}.json`)
    try {
      let reading = !opts.force && fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : null
      if (!reading) {
        if (!adult[arcana]) throw new Error(`no adult arcana ${arcana}`)
        reading = await generate(slotKey, arcana, adult[arcana])
        fs.writeFileSync(cacheFile, JSON.stringify(reading, null, 2))
      }
      const fields = toFields(reading, slotKey, arcana)
      if (opts.dry) console.error(`  [dry] ${key} → ${docs.length} doc(s): ${reading.summary.slice(0, 90)}…`)
      else {
        await mutate(docs.map((d) => ({patch: {id: d._id, set: fields}})))
        console.error(`  ✓ ${key} → ${docs.map((d) => d._id.replace('interpretationBlock.child.', '')).join(', ')}`)
      }
      ok++
    } catch (e) {
      failed++
      console.error(`  ✗ ${key}: ${e instanceof Error ? e.message : e}`)
    }
  }
}
await Promise.all(Array.from({length: opts.concurrency}, worker))

if (opts.publish && !opts.dry) {
  const drafts = [...groups.values()].flat().filter((d) => d._id.startsWith('drafts.'))
  for (const d of drafts) {
    const [fresh] = await query(`*[_id == $id]`, {id: d._id})
    if (!fresh) continue
    const {_rev, _updatedAt, _createdAt, ...rest} = fresh
    await mutate([{createOrReplace: {...rest, _id: d._id.replace(/^drafts\./, '')}}, {delete: {id: d._id}}])
  }
  console.error(`[cm:rewrite] published ${drafts.length} draft(s)`)
}

console.error(`[cm:rewrite] done ok=${ok} failed=${failed}${opts.dry ? ' (dry)' : ` backup=${path.relative(ROOT, backupFile)}`}`)
if (failed) exit(1)
