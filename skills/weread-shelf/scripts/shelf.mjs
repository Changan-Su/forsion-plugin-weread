#!/usr/bin/env node
/**
 * Read-only queries over the WeRead bookshelf (.db, plain JSON) kept by the forsion-plugin-weread plugin.
 * Prints one JSON document. Never writes a file, never uses the network, never needs the WeRead API key.
 *
 *   node shelf.mjs books  --vault <folder> [filters]
 *   node shelf.mjs search --vault <folder> <words…>
 *   node shelf.mjs book   --vault <folder> <title or id>
 *
 * Exit codes: 0 = answered (an empty result is a real "nothing matched"), 1 = the shelf could not be read, 2 = wrong arguments.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

const MAX_CHARS = 24_000 // whole output
const PART = 4_000 // one piece of a long text
const EXCERPT = 1_200 // one search hit

class Problem extends Error { constructor(code, message, extra = {}, exit = 1) { super(message); Object.assign(this, { code, extra, exit }) } }
const usage = (m) => new Problem('BAD_ARGUMENTS', m, {}, 2)
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
const why = (e) => String((e && e.code) || (e && e.name) || 'error')

// ── arguments ─────────────────────────────────────────────────────────────
const NUMBERS = ['min-progress', 'max-progress', 'min-minutes', 'max-minutes', 'limit', 'offset']
const DATES = ['finished-since', 'finished-until']
const WORD_FLAGS = ['vault', 'file', 'status', 'sort', 'kind', 'book']
const ALLOWED = {
  books: ['status', 'min-progress', 'max-progress', 'min-minutes', 'max-minutes', ...DATES, 'sort'],
  search: ['kind', 'book', 'all'],
  book: ['kind'],
}
const KINDS = ['highlight', 'thought', 'note']
const SORTS = { shelf: null, finished: 'finishedOn', progress: 'progressPercent', minutes: 'readingMinutes', highlights: 'highlights' }
function parseArgs(argv) {
  const [cmd, ...rest] = argv
  if (!ALLOWED[cmd]) throw usage('First argument must be books, search or book.')
  const o = { cmd, words: [] }
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (!a.startsWith('--')) { o.words.push(a); continue }
    const eq = a.indexOf('='), name = a.slice(2, eq < 0 ? undefined : eq)
    if (!['vault', 'file', 'limit', 'offset', ...ALLOWED[cmd]].includes(name)) throw usage(`"${cmd}" has no option --${name}.`)
    if (name === 'all') { o.all = true; continue }
    const v = eq < 0 ? rest[++i] : a.slice(eq + 1)
    if (v === undefined || v === '' || (eq < 0 && v.startsWith('--'))) throw usage(`--${name} needs a value.`)
    if (NUMBERS.includes(name)) {
      const n = Number(v)
      if (!Number.isFinite(n) || n < 0 || (['limit', 'offset'].includes(name) && !Number.isInteger(n)) || (name === 'limit' && n < 1)) throw usage(`--${name} needs a number, got "${v}".`)
      o[name] = n
    } else if (DATES.includes(name)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) throw usage(`--${name} needs a date like 2026-01-31, got "${v}".`)
      o[name] = v
    } else if (WORD_FLAGS.includes(name)) o[name] = v
  }
  if (!!o.vault === !!o.file) throw usage('Pass --vault <notes vault folder>, or --file <the .db file>.')
  if (cmd === 'books' && o.words.length) throw usage('"books" takes only options. To look for words use "search".')
  if (cmd !== 'books' && !o.words.some((w) => w.trim())) throw usage(cmd === 'search' ? '"search" needs at least one word.' : '"book" needs a title or id.')
  if (o.sort !== undefined && !Object.hasOwn(SORTS, o.sort)) throw usage(`--sort is ${Object.keys(SORTS).join(', ')}.`)
  if (o.kind !== undefined && o.kind !== 'any' && !KINDS.includes(o.kind)) throw usage('--kind is highlight, thought, note or any.')
  return o
}

// ── finding and reading the shelf ─────────────────────────────────────────
function parseShelf(text) {
  const d = JSON.parse(text)
  if (!isObj(d) || !Array.isArray(d.columns) || !Array.isArray(d.rows) || !d.columns.every(isObj) || !d.rows.every((r) => isObj(r) && isObj(r.cells) && (r.body == null || typeof r.body === 'string'))) throw new Error('shape')
  return d
}
const isShelf = (d) => d.rows.some((r) => String(r.id).startsWith('wr-')) && d.columns.some((c) => c.id === 'title')
const READ_FAILED = 'This is a read failure, not an empty shelf. Do not tell the user they have no books or highlights.'

function loadFile(file) {
  let text, st
  try { st = statSync(file); if (!st.isFile()) throw Object.assign(new Error(), { code: 'EISDIR' }); text = readFileSync(file, 'utf8') } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw new Problem('FILE_NOT_FOUND', `No file at ${file}. ${READ_FAILED}`)
    throw new Problem('FILE_UNREADABLE', `${file} exists but could not be read (${why(e)}). ${READ_FAILED}`)
  }
  let db
  try { db = parseShelf(text) } catch { throw new Problem('FILE_CORRUPT', `${file} was read but is not a valid Forsion database. ${READ_FAILED}`) }
  if (!isShelf(db)) throw new Problem('NOT_A_SHELF', `${file} is a database, but not a WeRead bookshelf.`)
  return { file, modified: st.mtime.toISOString(), db }
}
function loadVault(vault) {
  const files = [], blind = []
  const walk = (dir, top) => {
    let list
    try { list = readdirSync(dir, { withFileTypes: true }) } catch (e) {
      if (top && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) throw new Problem('VAULT_NOT_FOUND', `No folder at ${dir}. ${READ_FAILED}`)
      if (top) throw new Problem('VAULT_UNREADABLE', `${dir} exists but could not be listed (${why(e)}). ${READ_FAILED}`)
      blind.push(`${dir} (${why(e)})`); return
    }
    for (const e of list) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p, false)
      else if (/\.db$/i.test(e.name) && (e.isFile() || e.isSymbolicLink())) files.push(p)
    }
  }
  walk(vault, true)
  const found = [], corrupt = []
  for (const file of files) {
    let text
    try { text = readFileSync(file, 'utf8') } catch (e) { blind.push(`${file} (${why(e)})`); continue }
    if (!text.trim()) { corrupt.push(file); continue }
    // Other databases are none of our business; a broken file only matters when it holds WeRead rows.
    if (!text.includes('"wr-')) continue
    let db
    try { db = parseShelf(text) } catch { corrupt.push(file); continue }
    if (isShelf(db)) found.push({ file, modified: statSync(file).mtime.toISOString(), db })
  }
  if (found.length > 1) throw new Problem('SEVERAL_SHELVES', 'More than one WeRead bookshelf in this vault. Ask the user which one, then pass it with --file.', { files: found.map((f) => ({ file: f.file, modified: f.modified, books: f.db.rows.length })) })
  if (found.length) return { ...found[0], ...(corrupt.length || blind.length ? { alsoUnreadable: [...corrupt, ...blind] } : {}) }
  if (corrupt.length) throw new Problem('FILE_CORRUPT', `No readable bookshelf. These databases are empty or damaged, and one may be the bookshelf. ${READ_FAILED}`, { files: corrupt })
  if (blind.length) throw new Problem('FILE_UNREADABLE', `No bookshelf found, but some places could not be read, and it may be there. ${READ_FAILED}`, { places: blind })
  throw new Problem('SHELF_NOT_FOUND', `No WeRead bookshelf in ${vault}. The plugin may not have synced yet, or this is not the right vault. ${READ_FAILED}`)
}

// ── book pages ────────────────────────────────────────────────────────────
const unescape = (s) => s.replace(/\\([!-/:-@[-`{-~])/g, '$1')
const fold = (s) => String(s).normalize('NFKC').toLowerCase()
const SOURCE = /^(?:原文:|On: )/
/** Page text → pieces in page order: highlight (the book's words), thought (the user's comment made in WeRead), note (typed in Forsion). */
function pieces(body) {
  const out = []
  let fence = '', chapter = null, open = null, prose = null
  const text = (line) => { if (!prose) { if (!line.trim()) return; prose = { kind: 'note', chapter, lines: [] }; out.push(prose) } prose.lines.push(line) }
  for (const raw of (body || '').split('\n')) {
    const line = raw.replace(/\r$/, '')
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) { text(line); if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !line.trim().slice(f[1].length).trim()) fence = ''; continue }
    if (f) { fence = f[1]; open = null; text(line); continue }
    const h = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*$/.exec(line)
    if (h) {
      open = null
      if (h[1].length <= 3) { prose = null; chapter = h[1].length === 3 ? unescape(h[2]) : null } else text(line)
      continue
    }
    const c = /^> ?\[!(quote|note)[^\]]*\][+-]?[ \t]*(.*)$/.exec(line)
    if (c) { prose = null; open = { kind: c[1] === 'quote' ? 'highlight' : 'thought', chapter, lines: [c[2]] }; out.push(open); continue }
    if (open && line.startsWith('>')) { open.lines.push(line.replace(/^> ?/, '')); continue }
    open = null
    text(line)
  }
  return out.map((p) => {
    if (p.kind === 'note') return { kind: 'note', chapter: p.chapter, text: p.lines.join('\n').trim() }
    let lines = p.lines, passage
    const i = lines.length - 1
    if (p.kind === 'thought' && i > 1 && !lines[i - 1].trim() && SOURCE.test(lines[i])) { passage = unescape(lines[i].replace(SOURCE, '')); lines = lines.slice(0, i - 1) }
    return { kind: p.kind, chapter: p.chapter, text: lines.map(unescape).join('\n').trim(), ...(passage ? { passage } : {}) }
  }).filter((p) => p.text)
}

// ── rows ──────────────────────────────────────────────────────────────────
const num = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v))
const str = (v) => (v == null || v === '' ? null : String(v))
function minutes(v) {
  const m = /^(?:(\d+)\s*(?:时|h))?\s*(?:(\d+)\s*(?:分|m))?$/.exec(String(v ?? '').trim())
  return m && (m[1] || m[2]) ? Number(m[1] || 0) * 60 + Number(m[2] || 0) : null
}
const STATUS = { 读完: 'finished', Finished: 'finished', 在读: 'reading', Reading: 'reading' }
function bookOf(row, order) {
  const c = row.cells, list = pieces(row.body)
  const date = /^\d{4}-\d{2}-\d{2}/.exec(String(c.finished ?? ''))
  const counts = (k) => list.filter((p) => p.kind === k).length
  return {
    order, list,
    info: {
      id: String(row.id), title: str(c.title), author: str(c.author), status: STATUS[c.status] ?? str(c.status), progressPercent: num(c.progress), readingMinutes: minutes(c.time),
      finishedOn: date ? date[0] : null, publicRating: num(c.rating), highlights: counts('highlight'), thoughts: counts('thought'), ownNotes: counts('note'), ...(String(row.id).startsWith('wr-') ? {} : { addedByHand: true }),
    },
  }
}

// ── output ────────────────────────────────────────────────────────────────
/** Fills `results` up to the limits. Whatever is left out is counted, with the offset that continues. */
function page(head, all, o, limit) {
  const from = o.offset ?? 0, max = Math.min(o.limit ?? limit, 500), results = []
  let size = JSON.stringify(head).length + 400
  for (const x of all.slice(from, from + max)) {
    size += JSON.stringify(x).length + 2
    if (size > MAX_CHARS && results.length) break
    results.push(x)
  }
  const left = Math.max(0, all.length - from - results.length)
  return {
    ...head, total: all.length, offset: from, returned: results.length, remaining: left,
    ...(left ? { truncated: `INCOMPLETE: ${left} more not shown. Run the same command with --offset ${from + results.length} to continue.` } : {}),
    ...(from && from >= all.length ? { notice: `Offset ${from} is past the end; there are ${all.length} in total.` } : {}),
    results,
  }
}
function cut(text, terms) {
  if (text.length <= EXCERPT) return { text }
  const at = Math.max(0, Math.min(...terms.map((t) => text.toLowerCase().indexOf(t)).filter((i) => i >= 0), text.length) - 300)
  const from = at >= text.length ? 0 : at
  const part = text.slice(from, from + EXCERPT)
  return { text: `${from ? '…' : ''}${part}${from + EXCERPT < text.length ? '…' : ''}`, excerptOf: text.length }
}

const kindsOf = (o, fallback) => (!o.kind ? fallback : o.kind === 'any' ? KINDS : [o.kind])
function pick(books, name) {
  const q = fold(name).trim(), t = (b) => fold(b.info.title ?? '')
  const hit = [(b) => b.info.id === name, (b) => t(b) === q, (b) => t(b).includes(q)].map((f) => books.filter(f)).find((l) => l.length) || []
  if (!hit.length) throw new Problem('BOOK_NOT_FOUND', `The shelf was read, but no title on it matches "${name}". Run "books" to see the titles. Only books with highlights or thoughts are synced.`, {}, 0)
  if (hit.length > 1) throw new Problem('SEVERAL_BOOKS', `${hit.length} books match "${name}". Pass one id.`, { total: hit.length, books: hit.slice(0, 20).map((b) => ({ id: b.info.id, title: b.info.title, author: b.info.author })) }, 0)
  return hit[0]
}

function listBooks(books, o, head, columns) {
  const need = (id, used) => { if (used && !columns.has(id)) throw new Problem('COLUMN_MISSING', `The shelf no longer has the "${id}" column, so this filter or sort cannot be answered.`) }
  const has = (...k) => k.some((x) => o[x] !== undefined)
  const sort = o.sort ?? 'shelf'
  need('status', has('status')); need('progress', has('min-progress', 'max-progress') || sort === 'progress')
  need('time', has('min-minutes', 'max-minutes') || sort === 'minutes'); need('finished', has(...DATES) || sort === 'finished')
  const unknown = {}
  let list = books
  const range = (field, lo, hi) => {
    if (lo === undefined && hi === undefined) return
    list = list.filter((b) => {
      const v = b.info[field]
      if (v === null) { unknown[field] = (unknown[field] || 0) + 1; return false }
      return (lo === undefined || v >= lo) && (hi === undefined || v <= hi)
    })
  }
  if (o.status) { const want = STATUS[o.status] ?? o.status; list = list.filter((b) => b.info.status === want) }
  range('progressPercent', o['min-progress'], o['max-progress'])
  range('readingMinutes', o['min-minutes'], o['max-minutes'])
  range('finishedOn', o['finished-since'], o['finished-until'])
  const f = SORTS[sort]
  if (f) list = [...list].sort((a, b) => (a.info[f] === null) - (b.info[f] === null) || (a.info[f] < b.info[f] ? 1 : a.info[f] > b.info[f] ? -1 : a.order - b.order))
  if (Object.keys(unknown).length) head.leftOutBecauseUnknown = unknown // matched the other filters, but this value is blank
  return page(head, list.map((b) => b.info), o, 100)
}
function search(books, o, head) {
  const terms = [...new Set(o.words.map((w) => fold(w).trim()).filter(Boolean))]
  const kinds = kindsOf(o, ['highlight', 'thought']), all = [], perBook = []
  for (const b of o.book ? [pick(books, o.book)] : books) {
    let n = 0
    for (const p of b.list) {
      if (!kinds.includes(p.kind)) continue
      const hay = fold(`${p.text}\n${p.passage ?? ''}`), hits = terms.filter((t) => hay.includes(t))
      if (o.all ? hits.length < terms.length : !hits.length) continue
      n++
      all.push({ book: b.info.title, bookId: b.info.id, chapter: p.chapter, kind: p.kind, ...cut(p.text, hits), ...(p.passage ? { passage: cut(p.passage, hits).text } : {}), matched: hits })
    }
    if (n) perBook.push({ book: b.info.title, matches: n })
  }
  Object.assign(head, { words: terms, mode: o.all ? 'all words' : 'any word', kinds, booksSearched: o.book ? 1 : books.length, booksWithMatches: perBook.length, matchesPerBook: perBook.sort((x, y) => y.matches - x.matches).slice(0, 30) })
  return page(head, all, o, 60)
}
function oneBook(books, o, head) {
  const b = pick(books, o.words.join(' ')), kinds = kindsOf(o, KINDS)
  const all = b.list.filter((p) => kinds.includes(p.kind)).flatMap((p) => {
    const n = Math.ceil(p.text.length / PART)
    return Array.from({ length: n }, (_, i) => ({ kind: p.kind, chapter: p.chapter, text: p.text.slice(i * PART, (i + 1) * PART), ...(n > 1 ? { part: `${i + 1}/${n}` } : {}), ...(p.passage && !i ? { passage: p.passage.slice(0, PART) } : {}) }))
  })
  head.book = b.info
  return page(head, all, o, 500)
}

function main(argv) {
  const o = parseArgs(argv)
  const s = o.file ? loadFile(resolve(o.file)) : loadVault(resolve(o.vault))
  const books = s.db.rows.map(bookOf)
  const head = { ok: true, shelf: s.file, shelfName: basename(s.file), fileModified: s.modified, booksOnShelf: books.length, ...(s.alsoUnreadable ? { warning: { message: 'Some other databases or folders in the vault could not be read.', count: s.alsoUnreadable.length, places: s.alsoUnreadable.slice(0, 5) } } : {}) }
  if (o.cmd === 'books') return listBooks(books, o, head, new Set(s.db.columns.map((c) => c.id)))
  return o.cmd === 'search' ? search(books, o, head) : oneBook(books, o, head)
}

let out
try { out = main(process.argv.slice(2)) } catch (e) {
  const p = e instanceof Problem ? e : new Problem('UNEXPECTED', `${why(e)}. ${READ_FAILED}`)
  out = { ok: false, error: p.code, message: p.message, ...p.extra }
  process.exitCode = p.exit
}
process.stdout.write(`${JSON.stringify(out, null, 1)}\n`)
