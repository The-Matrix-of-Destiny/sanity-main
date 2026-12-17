#!/usr/bin/env node
/**
 * Attach the matrix-destiny.com children-report texts to our interpretationBlocks as
 * reference copy (`referenceEn`). Never touches bodyEnProduct: the reference is research
 * for our own rewrite, not product copy.
 *
 * Reads the fetched responses (one folder per DD.MM.YYYY with response-f.json / response-m.json),
 * dedupes them into one text per (type, arcana, gender), maps types to our positionKeys via
 * reference-map.json, and matches existing child blocks by (positionKey, arcanaNumber, gender).
 *
 * Usage:
 *   SANITY_STUDIO_PROJECT_ID=... SANITY_STUDIO_DATASET=production SANITY_WRITE_TOKEN=sk... \
 *     node scripts/child-matrix/reference-matrix-destiny.mjs [--dir ~/child-charts] [--apply]
 *
 * Without --apply it only reads Sanity, prints the plan and writes out/child-matrix/reference/.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {argv, env, exit} from 'node:process'
import {fileURLToPath} from 'node:url'
import {createClient} from '@sanity/client'

const here = path.dirname(fileURLToPath(import.meta.url))
const args = argv.slice(2)
const flag = (name) => args.includes(name)
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback)

const dir = opt('--dir', path.join(os.homedir(), 'child-charts'))
const apply = flag('--apply')
const outDir = path.join(here, '../../out/child-matrix/reference')
const map = JSON.parse(fs.readFileSync(path.join(here, 'reference-map.json'), 'utf8'))
const SOURCE = 'matrix-destiny.com'

// --- 1. Corpus: one text per (type, arcana, source id), with the genders whose reports carry it.
const byKey = new Map() // `${type}:${arcana}` -> Map(id -> {text, genders:Set})
const intros = {}
let reports = 0
const broken = []
for (const date of fs.readdirSync(dir).filter((d) => /^\d\d\.\d\d\.\d{4}$/.test(d))) {
  for (const g of ['f', 'm']) {
    const file = path.join(dir, date, `response-${g}.json`)
    if (!fs.existsSync(file)) continue
    let data
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      broken.push(path.relative(dir, file))
      continue
    }
    if (data?.ok !== true) {
      broken.push(path.relative(dir, file))
      continue
    }
    reports++
    for (const section of data.data) {
      for (const b of section.blocks) {
        if (map.sectionIntros[b.type_id]) {
          intros[map.sectionIntros[b.type_id]] = b.content.trim()
          continue
        }
        if (!map.types[b.type_id] || !b.combination) continue
        const key = `${b.type_id}:${Number(b.combination)}`
        const ids = byKey.get(key) ?? new Map()
        const entry = ids.get(b.id) ?? {text: b.content, genders: new Set()}
        entry.genders.add(g)
        ids.set(b.id, entry)
        byKey.set(key, ids)
      }
    }
  }
}

// "(14) It is very easy…" -> "It is very easy…"
const clean = (text) => text.replace(/^\(\d{1,2}\)\s*/, '').trim()

const corpus = []
for (const [key, ids] of byKey) {
  const [type, arcana] = key.split(':').map(Number)
  const gendered = ids.size > 1
  for (const [id, {text, genders}] of ids) {
    if (gendered && genders.size !== 1) throw new Error(`type ${type} arcana ${arcana}: id ${id} appears for both genders`)
    const gender = gendered ? ([...genders][0] === 'f' ? 'female' : 'male') : 'any'
    corpus.push({type, arcana, gender, sourceId: id, text: clean(text)})
  }
}
corpus.sort((a, b) => a.type - b.type || a.arcana - b.arcana || a.gender.localeCompare(b.gender))

// --- 2. Targets: corpus rows fanned out to our positionKeys.
const targets = corpus.flatMap((row) =>
  map.types[row.type].positionKeys.map((positionKey) => ({...row, positionKey})),
)

// --- 3. Match against Sanity (drafts included).
const token = env.SANITY_WRITE_TOKEN || env.SANITY_API_TOKEN
if (!env.SANITY_STUDIO_PROJECT_ID || !env.SANITY_STUDIO_DATASET || !token) {
  console.error('Set SANITY_STUDIO_PROJECT_ID, SANITY_STUDIO_DATASET and SANITY_WRITE_TOKEN (reading drafts needs a token).')
  exit(1)
}
const client = createClient({
  projectId: env.SANITY_STUDIO_PROJECT_ID,
  dataset: env.SANITY_STUDIO_DATASET,
  apiVersion: '2024-01-01',
  token,
  useCdn: false,
  perspective: 'raw',
})
if (flag('--restore')) {
  const docs = JSON.parse(fs.readFileSync(opt('--restore'), 'utf8'))
  for (let i = 0; i < docs.length; i += 50) {
    const tx = client.transaction()
    for (const doc of docs.slice(i, i + 50)) tx.createOrReplace(doc)
    await tx.commit()
  }
  console.log(`restored ${docs.length} docs from ${opt('--restore')}`)
  exit(0)
}

const blocks = await client.fetch(
  `*[_type == "interpretationBlock" && experienceKind == "child"]{
    _id, "positionKey": position->positionKey, arcanaNumber, gender, referenceEn
  }`,
)
const blockKey = (pk, arcana, gender) => `${pk}:${arcana}:${gender || 'any'}`
const docsByKey = new Map()
for (const b of blocks) {
  const k = blockKey(b.positionKey, b.arcanaNumber, b.gender)
  docsByKey.set(k, [...(docsByKey.get(k) ?? []), b])
}

const patches = []
const missing = []
for (const t of targets) {
  const docs = docsByKey.get(blockKey(t.positionKey, t.arcana, t.gender))
  if (!docs) {
    missing.push(t)
    continue
  }
  for (const doc of docs) {
    if (doc.referenceEn === t.text) continue
    patches.push({id: doc._id, positionKey: t.positionKey, arcana: t.arcana, gender: t.gender, sourceId: t.sourceId, text: t.text})
  }
}

// Blocks in a mapped slot that the reference never covers (expected: our extra arcana).
const covered = new Set(targets.map((t) => blockKey(t.positionKey, t.arcana, t.gender)))
const mappedSlots = new Set(targets.map((t) => t.positionKey))
const uncovered = blocks.filter(
  (b) => mappedSlots.has(b.positionKey) && !covered.has(blockKey(b.positionKey, b.arcanaNumber, b.gender)),
)

// --- 4. Report + artifacts.
fs.mkdirSync(outDir, {recursive: true})
fs.writeFileSync(path.join(outDir, 'corpus.json'), JSON.stringify({source: SOURCE, reports, corpus, intros}, null, 2))
fs.writeFileSync(path.join(outDir, 'patches.ndjson'), patches.map((p) => JSON.stringify(p)).join('\n') + '\n')
fs.writeFileSync(path.join(outDir, 'missing.ndjson'), missing.map((m) => JSON.stringify(m)).join('\n') + '\n')

const perSlot = {}
for (const t of targets) {
  const s = (perSlot[t.positionKey] ??= {reference: new Set(), gendered: 0, missing: 0})
  s.reference.add(t.arcana)
  if (t.gender !== 'any') s.gendered++
}
for (const m of missing) perSlot[m.positionKey].missing++
const uncoveredBySlot = {}
for (const b of uncovered) (uncoveredBySlot[b.positionKey] ??= new Set()).add(b.arcanaNumber)

console.log(`reports read: ${reports}${broken.length ? ` (skipped broken: ${broken.join(', ')})` : ''}`)
console.log(`unique reference texts: ${corpus.length} (+${Object.keys(intros).length} section intros)`)
console.log(`targets: ${targets.length}  patches: ${patches.length}  no matching block: ${missing.length}\n`)
console.log('slot'.padEnd(22), 'ref arcana'.padEnd(52), 'girl/boy', 'missing', ' blocks without reference')
for (const [pk, s] of Object.entries(perSlot)) {
  const ref = [...s.reference].sort((a, b) => a - b)
  const without = [...(uncoveredBySlot[pk] ?? [])].sort((a, b) => a - b)
  console.log(pk.padEnd(22), `${ref.length}: ${ref.join(',')}`.padEnd(52), String(s.gendered).padEnd(8), String(s.missing).padEnd(8), without.join(',') || '—')
}
console.log(`\nartifacts: ${path.relative(process.cwd(), outDir)}/{corpus.json,patches.ndjson,missing.ndjson}`)

if (!apply) {
  console.log('\nDry run. Re-run with --apply to write referenceEn / referenceSource.')
  exit(0)
}

// --product (testing only): also overwrite bodyEnProduct and clear bulletsEn, drafts only so
// nothing goes live. The full current docs are saved first; restore with --restore <file>.
const product = flag('--product')
const toWrite = product ? patches.filter((p) => p.id.startsWith('drafts.')) : patches
if (product) {
  const ids = [...new Set(toWrite.map((p) => p.id))]
  const docs = await client.fetch(`*[_id in $ids]`, {ids})
  const backupDir = path.join(here, '../../backups')
  fs.mkdirSync(backupDir, {recursive: true})
  const backup = path.join(backupDir, `child-matrix-before-reference-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  fs.writeFileSync(backup, JSON.stringify(docs, null, 2))
  console.log(`backed up ${docs.length} docs -> ${path.relative(process.cwd(), backup)}`)
}

const toBlocks = (text, sourceId) =>
  text
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p, i) => ({
      _type: 'block',
      _key: `ref${sourceId}p${i}`,
      style: 'normal',
      markDefs: [],
      children: [{_type: 'span', _key: `ref${sourceId}s${i}`, text: p, marks: []}],
    }))

for (let i = 0; i < toWrite.length; i += 50) {
  const tx = client.transaction()
  for (const p of toWrite.slice(i, i + 50)) {
    const fields = {referenceEn: p.text, referenceSource: `${SOURCE}#${p.sourceId}`}
    if (product) fields.bodyEnProduct = toBlocks(p.text, p.sourceId)
    tx.patch(p.id, (patch) => {
      const next = patch.set(fields)
      return product ? next.unset(['bulletsEn']) : next
    })
  }
  await tx.commit({autoGenerateArrayKeys: true})
  console.log(`patched ${Math.min(i + 50, toWrite.length)}/${toWrite.length}`)
}
