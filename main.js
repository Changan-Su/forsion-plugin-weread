/**
 * 微信读书:把有划线或想法的书同步成一份数据库「书架.db」。
 *
 * 前半段 core 是纯函数(check.mjs 单独拿出来测),后半段接宿主。
 * 会丢用户内容的几条规矩:
 *  - 书页只插入,不改不删已有的字(insertItems 按偏移插入)。
 *  - 划线只有从磁盘读回、确认在书页里,才在清单(ledger.json)里算同步过。写表前清单里只预记打算写的单元格(next)和新书(fresh)。
 *    清单读不到或解析不了就停,不当成空。
 *  - 光标在书页里时不写:宿主换掉正文后光标会跳到文末,用户接着打的字会接进最后一条划线。
 */
const core = (() => {
  const GATEWAY = 'https://i.weread.qq.com/api/agent/gateway'
  const SKILL_VERSION = '1.0.6'

  const WORDS = {
    zh: {
      shelf: '书架', covers: '封面', notes: '我的笔记', marks: '划线与想法', review: '点评', noChapter: '未分章节', source: '原文:',
      cols: { title: '书名', cover: '封面', status: '状态', time: '时长', progress: '进度', finished: '读完', author: '作者', rating: '评分', url: '链接' },
      reading: '在读', done: '读完', gallery: '画廊', table: '表格', hour: '时', minute: '分', gap: '',
    },
    en: {
      shelf: 'Bookshelf', covers: 'Covers', notes: 'My notes', marks: 'Highlights and thoughts', review: 'Review', noChapter: 'No chapter', source: 'On: ',
      cols: { title: 'Title', cover: 'Cover', status: 'Status', time: 'Time read', progress: 'Progress', finished: 'Finished', author: 'Author', rating: 'Rating', url: 'Link' },
      reading: 'Reading', done: 'Finished', gallery: 'Gallery', table: 'Table', hour: 'h', minute: 'm', gap: ' ',
    },
  }
  const COL_TYPES = { title: 'text', cover: 'file', status: 'select', time: 'text', progress: 'number', finished: 'date', author: 'text', rating: 'number', url: 'url' }

  /** 带代号的错误。界面按 code 选文案,detail 只放不含个人内容的短词(接口名、错误码)。 */
  const fail = (code, detail) => Object.assign(new Error(detail ? `${code}: ${detail}` : code), { code, detail: detail || '' })
  const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v)

  // ── MD5(只为拼微信读书网页版的书籍地址)────────────────────────────────
  function md5(text) {
    const bytes = new TextEncoder().encode(text)
    const words = new Array((((bytes.length + 8) >> 6) + 1) * 16).fill(0)
    bytes.forEach((b, i) => { words[i >> 2] |= b << ((i % 4) * 8) })
    words[bytes.length >> 2] |= 0x80 << ((bytes.length % 4) * 8)
    words[words.length - 2] = bytes.length * 8
    const S = [[7, 12, 17, 22], [5, 9, 14, 20], [4, 11, 16, 23], [6, 10, 15, 21]]
    const K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0)
    let [a0, b0, c0, d0] = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476]
    for (let o = 0; o < words.length; o += 16) {
      let [a, b, c, d] = [a0, b0, c0, d0]
      for (let i = 0; i < 64; i++) {
        const r = i >> 4
        const f = r === 0 ? (b & c) | (~b & d) : r === 1 ? (d & b) | (~d & c) : r === 2 ? b ^ c ^ d : c ^ (b | ~d)
        const g = r === 0 ? i : r === 1 ? (5 * i + 1) % 16 : r === 2 ? (3 * i + 5) % 16 : (7 * i) % 16
        const x = (a + f + K[i] + words[o + g]) | 0
        const s = S[r][i % 4]
        a = d; d = c; c = b; b = (b + ((x << s) | (x >>> (32 - s)))) | 0
      }
      a0 = (a0 + a) | 0; b0 = (b0 + b) | 0; c0 = (c0 + c) | 0; d0 = (d0 + d) | 0
    }
    return [a0, b0, c0, d0].map((n) => [0, 8, 16, 24].map((s) => ((n >>> s) & 255).toString(16).padStart(2, '0')).join('')).join('')
  }

  /** 微信读书网页版的书籍地址(编号换算规则与网页端一致)。 */
  function readerUrl(bookId) {
    const id = String(bookId), h = md5(id)
    const numeric = /^\d+$/.test(id)
    const parts = numeric
      ? (id.match(/.{1,9}/g) || []).map((p) => Number(p).toString(16))
      : [Array.from(id, (c) => c.charCodeAt(0).toString(16)).join('')]
    let out = h.slice(0, 3) + (numeric ? '3' : '4') + '2' + h.slice(-2)
    out += parts.map((p) => p.length.toString(16).padStart(2, '0') + p).join('g')
    if (out.length < 20) out += h.slice(0, 20 - out.length)
    return `https://weread.qq.com/web/reader/${out}${md5(out).slice(0, 3)}`
  }

  // ── 文字 ────────────────────────────────────────────────────────────────
  /** 让书里的文字按原样显示,不被当成 Markdown。 */
  function escapeLine(line, atLineStart) {
    let s = line.replace(/[\\`*_[<~$]/g, '\\$&').replace(/&(?=#?\w+;)/g, '\\&')
    if (atLineStart) s = s.replace(/^(\d+)([.)])/, '$1\\$2').replace(/^[-+#>]/, '\\$&')
    return s
  }
  const linesOf = (text) => String(text).split(/\r\n|[\r\n\u2028\u2029]/).map((l) => l.trim()).filter(Boolean)
  /** 比对用:只留文字和数字。编辑器会改写转义和强调符号,原样比会认不出自己写的行。 */
  function norm(text) {
    const s = String(text).replace(/&(?:#\w+|\w+);/g, '')
    return s.normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '') || s.replace(/[\s\\]/g, '')
  }

  function callout(item, lang) {
    const lines = linesOf(item.text)
    const head = item.kind === 'quote' ? '> [!quote|〰️] ' : '> [!note|✍️] '
    const out = lines.map((l, i) => (i ? '> ' : head) + escapeLine(l, i > 0))
    if (item.source) out.push('>', '> ' + WORDS[lang].source + linesOf(item.source).map((l) => escapeLine(l, false)).join(' '))
    return out.join('\n')
  }

  /** 逐行扫一遍正文:标题(代码块里的不算)和标注块,带偏移。 */
  function scan(body) {
    const heads = [], blocks = []
    let at = 0, fence = '', chapter = '', block = null
    for (const line of body.split('\n')) {
      const end = at + line.length
      const text = line.replace(/\r$/, '')
      const f = /^ {0,3}(`{3,}|~{3,})/.exec(text)
      if (fence) { if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !text.trim().slice(f[1].length).trim()) fence = '' }
      else if (f) fence = f[1]
      else {
        const h = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*$/.exec(text)
        if (h) { heads.push({ level: h[1].length, text: norm(h[2]), at }); if (h[1].length <= 3) chapter = norm(h[2]) }
        const c = /^> ?\[!(quote|note)[^\]]*\][+-]?[ \t]*(.*)$/.exec(text)
        if (c) { block = { kind: c[1], chapter, lines: [c[2]] }; blocks.push(block) }
        else if (block && /^>/.test(text)) block.lines.push(text.replace(/^> ?/, ''))
        else block = null
      }
      at = end + 1
    }
    return { heads, blocks, fence }
  }
  const blockKey = (chapterLabel, kind, text) => `${norm(chapterLabel)}|${kind}|${norm(text)}`
  const itemKey = (item, label, lang) => blockKey(label, item.kind, linesOf(item.text).join('') + (item.source ? WORDS[lang].source + linesOf(item.source).join('') : ''))
  /** 书页里现有的划线和想法。 */
  const presentKeys = (body) => tally(scan(body || '').blocks.map((b) => `${b.chapter}|${b.kind}|${norm(b.lines.join(''))}`))
  function tally(keys) { const m = new Map(); for (const k of keys) m.set(k, (m.get(k) || 0) + 1); return m }
  /** 书页里已经有哪几条、还缺哪几条。同一章里文字相同的划线按条数对;base = 其中属于以前同步过的条数。 */
  function split(body, plan, lang) {
    const left = presentKeys(body)
    for (const [k, n] of Object.entries(plan.base || {})) left.set(k, (left.get(k) || 0) - n)
    const have = [], todo = []
    for (const it of plan.items) {
      const k = itemKey(it, plan.labels[it.chapter], lang), n = left.get(k) || 0
      if (n > 0) { left.set(k, n - 1); have.push(it) } else todo.push(it)
    }
    return { have, todo }
  }
  /** old = 清单里记过的划线。用户删掉的不占条数,所以取书页里实际剩下的。 */
  function baseOf(body, old, labels, lang) {
    const now = presentKeys(body), out = {}
    for (const [k, n] of tally(old.filter((it) => labels[it.chapter]).map((it) => itemKey(it, labels[it.chapter], lang)))) if (now.get(k)) out[k] = Math.min(n, now.get(k))
    return out
  }

  /** 把新划线插进对应章节末尾。只插入,原有的字一个不动。groups = [{ label, order, items }];orderOf = 章节名 → 顺序。 */
  function insertItems(body, groups, orderOf, lang) {
    const w = WORDS[lang]
    let out = body
    const put = (pos, text) => { out = out.slice(0, pos) + text + out.slice(pos) }
    const tail = (from, to) => { const m = /\s*$/.exec(out.slice(from, to)); return to - m[0].length } // 最后一个非空白字之后
    // 用户留了个没闭合的代码块:它会一直延续到文末,先补上结尾,新内容才不会掉进代码里
    if (groups.some((g) => g.items.length) && scan(out).fence) put(tail(0, out.length), `\n${scan(out).fence}`)
    const section = () => {
      const { heads } = scan(out)
      const i = heads.findIndex((h) => h.level === 2 && h.text === norm(w.marks))
      if (i < 0) return null
      const next = heads.slice(i + 1).find((h) => h.level <= 2)
      const end = next ? next.at : out.length
      return { start: heads[i].at, end, chapters: heads.filter((h) => h.at > heads[i].at && h.at < end) }
    }
    for (const g of [...groups].sort((a, b) => a.order - b.order)) {
      if (!g.items.length) continue
      const text = g.items.map((it) => callout(it, lang)).join('\n\n')
      if (!section()) put(tail(0, out.length), `${out.trim() ? '\n\n' : ''}## ${w.marks}\n`)
      const s = section()
      const own = s.chapters.findIndex((h) => h.level === 3 && h.text === norm(g.label))
      if (own >= 0) {
        const next = s.chapters.slice(own + 1).find((h) => h.level <= 3)
        put(tail(s.chapters[own].at, next ? next.at : s.end), `\n\n${text}`)
        continue
      }
      const block = `### ${escapeLine(linesOf(g.label).join(' '), false)}\n\n${text}`
      const after = s.chapters.find((h) => h.level === 3 && orderOf.has(h.text) && orderOf.get(h.text) > g.order)
      if (after) put(after.at, `${block}\n\n`)
      else put(tail(s.start, s.end), `\n\n${block}`)
    }
    return out.endsWith('\n') || out === body ? out : `${out}\n`
  }

  // ── 微信读书的返回 → 本地结构 ──────────────────────────────────────────
  const num = (v) => { const n = typeof v === 'string' && v.trim() ? Number(v) : v; return typeof n === 'number' && Number.isFinite(n) ? n : undefined }
  const rangeStart = (r) => num(String(r ?? '').split('-')[0]) ?? 0

  /** 章节编号 → { order, label }。同名章节带上上一级的名字,还重就加序号,书页里才分得开。 */
  function chapterMap(chapters) {
    const list = (Array.isArray(chapters) ? chapters : []).filter((c) => isObj(c) && c.chapterUid != null)
      .map((c, i) => ({ uid: String(c.chapterUid), order: num(c.chapterIdx) ?? i, level: num(c.level) ?? 1, title: linesOf(c.title ?? '').join(' ') || `#${c.chapterUid}` }))
      .sort((a, b) => a.order - b.order)
    const count = new Map()
    for (const c of list) count.set(norm(c.title), (count.get(norm(c.title)) || 0) + 1)
    const used = new Set(), out = new Map()
    list.forEach((c, i) => {
      let label = c.title
      if (count.get(norm(c.title)) > 1) {
        const parent = list.slice(0, i).reverse().find((p) => p.level < c.level)
        if (parent) label = `${parent.title} · ${c.title}`
      }
      for (let n = 2, base = label; used.has(norm(label)); n++) label = `${base} (${n})`
      used.add(norm(label))
      out.set(c.uid, { order: c.order, label })
    })
    return out
  }

  const REVIEW = 'review', NONE = 'none'
  /** 一本书的划线和想法,按章节、位置排好。ids 里任意一个在清单里就算同步过。 */
  function toItems(bookmarks, reviews) {
    const out = []
    const push = (kind, chapter, range, text, id, source) => {
      if (!linesOf(text ?? '').length) return
      const mark = md5(`${kind}|${chapter}|${range ?? ''}|${norm(text)}`).slice(0, 12)
      out.push({ kind, chapter, pos: rangeStart(range), text: String(text), ids: [...(id != null && id !== '' ? [`i:${id}`] : []), `h:${mark}`], ...(source ? { source } : {}) })
    }
    for (const b of bookmarks) if (isObj(b)) push('quote', b.chapterUid == null ? NONE : String(b.chapterUid), b.range, b.markText, b.bookmarkId)
    const quoted = out.map((i) => norm(i.text))
    for (const wrap of reviews) {
      const r = isObj(wrap) && isObj(wrap.review) ? wrap.review : wrap
      if (!isObj(r)) continue
      const id = r.reviewId ?? (isObj(wrap) ? wrap.reviewId : undefined)
      if (num(r.type) === 4) { push('note', REVIEW, '', r.content, id); continue }
      if (num(r.type) !== 1) continue
      // 想法针对的那句话没有单独划线时,把原文带上,否则看不出在说什么
      const abs = typeof r.abstract === 'string' ? r.abstract : ''
      const known = !norm(abs) || quoted.some((q) => q.includes(norm(abs)))
      push('note', r.chapterUid == null ? NONE : String(r.chapterUid), r.range, r.content, id, known ? '' : abs)
    }
    const seen = new Set()
    return out.filter((i) => !i.ids.some((k) => seen.has(k)) && (i.ids.forEach((k) => seen.add(k)), true))
      .map((i, n) => ({ i, n })).sort((a, b) => a.i.pos - b.i.pos || (a.i.kind === b.i.kind ? a.n - b.n : a.i.kind === 'quote' ? -1 : 1)).map((x) => x.i)
  }

  const day = (sec) => {
    const n = num(sec)
    if (!n || n <= 0) return undefined
    const d = new Date(n > 1e11 ? n : n * 1000)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }
  function readingTime(sec, lang) {
    const n = num(sec) || 0, w = WORDS[lang], h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60)
    return [h ? h + w.hour : '', m ? m + w.minute : ''].filter(Boolean).join(w.gap) || undefined
  }
  function rating(v) {
    const n = num(v)
    if (!n || n <= 0) return undefined
    return Math.round((n > 100 ? n / 100 : n > 10 ? n / 10 : n) * 10) / 10
  }
  /** 各列该填什么。undefined = 微信读书没给,原来的值留着;null = 明确没有,清空。封面另算。 */
  function cellsOf(book, progress, info, lang) {
    const w = WORDS[lang]
    const out = { title: linesOf(book.title).join(' ') || String(book.bookId), author: linesOf(book.author ?? '').join(' ') || undefined, url: readerUrl(book.bookId) }
    if (isObj(progress) && Object.keys(progress).length) { // 没给进度就不碰这几列,不当成 0
      // 真接口里 recordReadingTime 一直是 0(等于没给),秒数在 readingTime
      const sec = num(progress.recordReadingTime) || num(progress.readingTime)
      const pct = num(progress.progress), finished = day(progress.finishTime)
      Object.assign(out, {
        status: finished || (pct ?? 0) >= 100 ? w.done : w.reading,
        time: sec === undefined ? undefined : readingTime(sec, lang) ?? null,
        progress: pct === undefined ? undefined : Math.round(Math.min(100, Math.max(0, pct))),
        finished: num(progress.finishTime) === undefined ? undefined : finished ?? null,
      })
    }
    if (info && num(info.newRating) !== undefined) out.rating = rating(info.newRating) ?? null
    return out
  }

  // ── 表 ──────────────────────────────────────────────────────────────────
  const rowId = (bookId) => `wr-${String(bookId).replace(/[^\w-]/g, (c) => `~${c.codePointAt(0).toString(16)}`)}`
  const same = (a, b) => JSON.stringify(a === undefined || a === '' ? null : a) === JSON.stringify(b === undefined || b === '' ? null : b)
  /** 这一格还是插件上次写的吗。没记过的格子算用户的。 */
  const owns = (book, id, cur) => !!book && ((Object.hasOwn(book.cells, id) && same(cur, book.cells[id])) || (!!book.next && Object.hasOwn(book.next, id) && same(cur, book.next[id])))
  /** 写之前先记下打算写什么:写完没来得及确认就退出时,下次认得出是自己写的。用户改过的格子不进来。 */
  function intend(book, plan, row) {
    const next = {}
    for (const id of Object.keys(COL_TYPES)) {
      const v = plan.cells[id]
      if (!row || book.fresh) next[id] = v ?? null
      else if (v !== undefined && owns(book, id, row.cells[id])) next[id] = v
    }
    return next
  }
  const emptyBody = (lang) => `## ${WORDS[lang].notes}\n\n\n\n## ${WORDS[lang].marks}\n`

  /** 每本书的章节名一旦用过就固定下来(记在清单里),微信读书改了章节名也不会另起一节。 */
  function groupsOf(plan, items, lang) {
    const by = new Map()
    for (const it of items) by.set(it.chapter, [...(by.get(it.chapter) || []), it])
    return [...by].map(([uid, list]) => ({ label: plan.labels[uid], order: plan.orders[uid], items: list }))
  }
  function applyItems(body, plan, lang) {
    const { todo } = split(body, plan, lang)
    if (!todo.length) return body
    const orderOf = new Map(Object.entries(plan.labels).map(([uid, label]) => [norm(label), plan.orders[uid]]))
    return insertItems(body, groupsOf(plan, todo, lang), orderOf, lang)
  }

  /** 给章节定名和定序。known = 清单里已经用过的名字。 */
  function placeChapters(items, chapters, known, lang) {
    const labels = { ...known }, orders = {}
    const taken = new Set(Object.values(known).map(norm))
    for (const uid of new Set([...Object.keys(known), ...items.map((i) => i.chapter)])) {
      const c = chapters.get(uid)
      orders[uid] = uid === REVIEW ? 1e9 : uid === NONE ? 1e9 - 1 : c ? c.order : 1e8 + (num(uid) ?? 0)
      if (labels[uid]) continue
      let label = uid === REVIEW ? WORDS[lang].review : uid === NONE ? WORDS[lang].noChapter : c ? c.label : `#${uid}`
      for (let n = 2, base = label; taken.has(norm(label)); n++) label = `${base} (${n})`
      taken.add(norm(label)); labels[uid] = label
    }
    return { labels, orders }
  }

  function newRow(plan, lang) {
    return { id: rowId(plan.bookId), cells: Object.fromEntries(Object.entries(plan.cells).filter(([, v]) => v !== undefined && v !== null)), body: applyItems(emptyBody(lang), plan, lang) }
  }
  function newShelf(plans, lang) {
    const w = WORDS[lang]
    return {
      version: 3, name: w.shelf,
      columns: Object.keys(COL_TYPES).map((id) => ({ id, name: w.cols[id], type: COL_TYPES[id], ...(id === 'status' ? { options: [w.reading, w.done] } : {}), ...(id === 'progress' ? { unitSuffix: '%' } : {}) })),
      rows: plans.map((p) => newRow(p, lang)),
      views: [{ id: 'gallery', name: w.gallery, type: 'gallery', hidden: ['author', 'rating', 'url'] }, { id: 'table', name: w.table, type: 'table' }],
    }
  }

  /** mutateDb 的回调:纯函数,要写什么只看传进来的 db 和 plans。没有改动返回 null。 */
  function applyPlans(db, plans, ledger, lang) {
    const cols = new Map(db.columns.map((c) => [c.id, c.type]))
    let changed = false
    const added = []
    const rows = db.rows.slice()
    for (const plan of plans) {
      const i = rows.findIndex((r) => r.id === rowId(plan.bookId))
      const book = ledger.books[plan.bookId]
      if (i < 0) {
        if (!book || book.fresh) { const r = newRow(plan, lang); r.cells = Object.fromEntries(Object.entries(r.cells).filter(([id]) => cols.get(id) === COL_TYPES[id])); added.push(r); changed = true }
        continue // 用户删掉的书不再加回来
      }
      const row = rows[i], cells = { ...row.cells }
      let touched = false
      for (const [id, value] of Object.entries(plan.cells)) {
        if (cols.get(id) !== COL_TYPES[id]) continue // 列被删了或改了类型
        if (value === undefined || !owns(book, id, cells[id]) || same(cells[id], value)) continue
        if (value === null) delete cells[id]; else cells[id] = value
        touched = true
      }
      const body = applyItems(row.body ?? '', plan, lang)
      if (body !== (row.body ?? '')) touched = true
      if (touched) { rows[i] = { ...row, cells, ...(body !== (row.body ?? '') ? { body } : {}) }; changed = true }
    }
    return changed ? { ...db, version: Math.max(db.version, 2), rows: [...added, ...rows] } : null
  }

  /** 写完从磁盘读回来对账:确实在书页里的才记进清单。返回新清单和还没落地的书。 */
  function confirm(db, plans, ledger, lang, wrote = false) {
    const next = structuredClone(ledger), missing = []
    for (const plan of plans) {
      const row = db.rows.find((r) => r.id === rowId(plan.bookId))
      const book = next.books[plan.bookId]
      if (!row) {
        // 表刚写成功却没有这一行 = 用户当场删了,不再加回来;没确认写过的留着 fresh,下次再建
        if (book.fresh && !wrote) missing.push(plan.bookId)
        if (wrote) { delete book.fresh; delete book.next }
        continue
      }
      const { have, todo } = split(row.body ?? '', plan, lang)
      for (const it of have) { for (const k of it.ids) book.done[k] = 1; book.chapters[it.chapter] = plan.labels[it.chapter] }
      for (const [id, v] of Object.entries(book.next || {})) if (same(row.cells[id], v)) book.cells[id] = v ?? null
      delete book.next; delete book.fresh
      if (!todo.length) { if (plan.sig) book.sig = plan.sig } else missing.push(plan.bookId)
    }
    return { ledger: next, missing }
  }

  // ── 清单 ────────────────────────────────────────────────────────────────
  const emptyLedger = (dbPath, lang) => ({ v: 1, dbPath, lang, books: {} })
  const freshBook = () => ({ cells: {}, chapters: {}, done: {} })
  /** null = 从没存过。存过但读不懂一律抛错,不当成空。 */
  function parseLedger(text) {
    if (text === null) return null
    let l
    try { l = JSON.parse(text) } catch { throw fail('ledger') }
    const ok = isObj(l) && l.v === 1 && typeof l.dbPath === 'string' && l.dbPath && Object.hasOwn(WORDS, l.lang) && isObj(l.books)
      && Object.values(l.books).every((b) => isObj(b) && isObj(b.cells) && isObj(b.chapters) && isObj(b.done) && (b.next === undefined || isObj(b.next)))
    if (!ok) throw fail('ledger')
    return l
  }
  function parseShelf(text) {
    let d
    try { d = JSON.parse(text) } catch { throw fail('corrupt') }
    if (!isObj(d) || !Array.isArray(d.columns) || !Array.isArray(d.rows) || !d.rows.every((r) => isObj(r) && isObj(r.cells))) throw fail('corrupt')
    return d
  }
  const isShelf = (d) => d.rows.some((r) => String(r.id).startsWith('wr-')) && d.columns.some((c) => c.id === 'title')
  const shelfLang = (d, fallback) => {
    for (const lang of Object.keys(WORDS)) if (d.rows.some((r) => String(r.id).startsWith('wr-') && scan(r.body ?? '').heads.some((h) => h.level === 2 && h.text === norm(WORDS[lang].marks)))) return lang
    return fallback
  }

  /** 返回值只留形状(字段名、类型、个数),不留内容。接口对不上时拿它排查。 */
  function shapeOf(v, depth = 0) {
    if (Array.isArray(v)) return v.length ? { array: v.length, of: depth > 5 ? '…' : shapeOf(v[0], depth + 1) } : { array: 0 }
    if (!isObj(v)) return v === null ? 'null' : typeof v
    if (depth > 5) return '…'
    const keys = Object.keys(v)
    if (keys.length > 60 || keys.some((k) => !/^[A-Za-z_]\w{0,40}$/.test(k))) return { map: keys.length }
    return Object.fromEntries(keys.map((k) => [k, shapeOf(v[k], depth + 1)]))
  }

  // ── 网关 ────────────────────────────────────────────────────────────────
  const AUTH_CODES = new Set([-2010, -2012, -2013, 401, 403])
  /** 同一时刻最多放 max 个请求出去,其余排队。宿主每个插件最多 8 个在飞,多出来的当场以 net_failed 拒绝。 */
  function throttle(request, max) {
    const queue = []
    let flying = 0
    const next = () => { flying--; const go = queue.shift(); if (go) go() }
    return async (url, init, alive) => {
      if (flying >= max) await new Promise((r) => queue.push(r))
      flying++
      try { if (alive) alive(); return await request(url, init) } finally { next() }
    }
  }
  /** 从宿主的报错里只取原因,不带网址等内容。 */
  const netReason = (e) => { const m = String((e && e.message) || ''); return /concurrent/.test(m) ? 'too_many' : (/\b(ERR_[A-Z_]+|E[A-Z]{4,}|HTTP2?_[A-Z_]+)\b/.exec(m) || [])[1] || '' }

  const RETRY = [2000, 5000, 15_000]
  /** request(url, init, alive) = 经 throttle 的 ctx.net.request。网络错误、429 和 5xx 隔 2、5、15 秒各重试一次,其他错误直接抛出。 */
  function gateway(request, key, { sleep, onShape, onFail, alive, retries = RETRY.length }) {
    return async function call(api, params = {}) {
      for (let tryNo = 0; ; tryNo++) {
        alive()
        let err
        try {
          const res = await request(GATEWAY, {
            method: 'POST', timeoutMs: 30_000,
            headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ api_name: api, skill_version: SKILL_VERSION, ...params }),
          }, alive)
          if (res.status === 401 || res.status === 403) throw fail('auth')
          if (res.status === 429 || res.status >= 500) throw Object.assign(fail('busy', `HTTP ${res.status}`), { again: true })
          if (res.status !== 200) throw fail('api', `${api} HTTP ${res.status}`)
          let data
          try { data = res.json() } catch { throw fail('reply', api) }
          if (!isObj(data)) throw fail('reply', api)
          onShape(api, data)
          const code = num(data.errcode) ?? 0
          if (AUTH_CODES.has(code)) throw fail('auth')
          if (code !== 0) throw fail('api', `${api} ${code}`)
          return data
        } catch (e) {
          if (e && e.code && !String(e.code).startsWith('net_')) err = e
          else {
            const why = netReason(e), code = String((e && e.code) || '')
            err = Object.assign(fail(why !== 'too_many' && (code === 'net_failed' || code === 'net_timeout') ? 'offline' : 'net', why || code), { again: true })
          }
          if (onFail && err.code !== 'stopped') onFail(api, err)
        }
        if (!err.again || tryNo >= retries) throw err
        await sleep(RETRY[tryNo])
      }
    }
  }

  async function fetchNotebooks(call) {
    const books = new Map()
    let lastSort
    for (let page = 0; page < 200; page++) {
      const data = await call('/user/notebooks', { count: 100, ...(lastSort === undefined ? {} : { lastSort }) })
      if (!Array.isArray(data.books)) throw fail('reply', '/user/notebooks')
      const before = books.size
      for (const entry of data.books) {
        if (!isObj(entry)) continue
        const b = isObj(entry.book) ? entry.book : entry
        const id = b.bookId ?? entry.bookId
        if (id == null || id === '' || books.has(String(id))) continue
        const counts = ['noteCount', 'reviewCount', 'bookmarkCount'].map((k) => num(entry[k]) ?? '')
        books.set(String(id), {
          bookId: String(id), title: b.title ?? '', author: b.author ?? '', cover: typeof b.cover === 'string' ? b.cover : '',
          sort: num(entry.sort) ?? 0, sig: num(entry.sort) === undefined ? '' : [entry.sort, ...counts].join('/'),
        })
      }
      const last = data.books[data.books.length - 1]
      if (!num(data.hasMore) && data.hasMore !== true) break
      if (!data.books.length) break
      if (books.size === before || page === 199) throw fail('reply', '/user/notebooks') // 还说有下一页,却翻不动
      lastSort = last.sort
    }
    return [...books.values()].sort((a, b) => b.sort - a.sort)
  }

  async function fetchReviews(call, bookId) {
    const out = [], seen = new Set()
    let synckey = 0, whole = true
    seen.add(0)
    for (let page = 0; page < 200; page++) {
      const data = await call('/review/list/mine', { bookid: bookId, synckey, count: 100 })
      const list = Array.isArray(data.reviews) ? data.reviews : []
      if (!Array.isArray(data.reviews)) whole = false
      out.push(...list)
      if ((!num(data.hasMore) && data.hasMore !== true) || !list.length) break
      if (data.synckey === undefined || seen.has(data.synckey) || page === 199) { whole = false; break } // 翻不动:取到的照常追加,这本下次再看
      seen.add(data.synckey); synckey = data.synckey
    }
    return { list: out, whole }
  }

  /** 一本书的划线、想法、章节。whole = 返回里该有的栏都在;不全的话这本下次还要再看。 */
  async function fetchNotes(call, bookId) {
    const [marks, reviews, chapters] = await Promise.all([call('/book/bookmarklist', { bookId }), fetchReviews(call, bookId), call('/book/chapterinfo', { bookId })])
    // 有的返回把章节包在 data[0].updated 里
    const ch = Array.isArray(chapters.chapters) ? chapters.chapters : Array.isArray(chapters.data) && isObj(chapters.data[0]) ? chapters.data[0].updated : []
    return { items: toItems(Array.isArray(marks.updated) ? marks.updated : [], reviews.list), chapters: chapterMap(ch), whole: Array.isArray(marks.updated) && reviews.whole }
  }

  return { WORDS, COL_TYPES, REVIEW, NONE, md5, readerUrl, norm, escapeLine, callout, scan, presentKeys, itemKey, split, baseOf, insertItems, chapterMap, toItems, cellsOf, rating, readingTime, day, rowId, same, owns, intend, emptyBody, applyItems, placeChapters, newRow, newShelf, applyPlans, confirm, emptyLedger, freshBook, parseLedger, parseShelf, isShelf, shelfLang, shapeOf, throttle, gateway, fetchNotebooks, fetchNotes, fail, num, isObj }
})()
/* @@HOST */

const TEXT = {
  zh: {
    title: '微信读书', cmdSync: '微信读书：立即同步', cmdOpen: '微信读书：打开书架',
    connect: '连接', keyRow: 'API Key', keyDesc: '只存在这台电脑的系统加密存储里。', getRow: '还没有 Key？', getDesc: '打开微信读书的 Skill 页面，登录微信读书账号，点「创建 Key」再点「复制 Key」，回到这里粘贴。', getBtn: '去申请', keySaved: '已保存。要换一把就在这里粘贴新的。', keyPh: '粘贴 API Key', keyPhSaved: '已保存，留空就不变', save: '连接',
    disconnect: '断开', disconnectRow: '断开连接', disconnectDesc: '删掉存着的 Key，不再同步。书架和书页都留着。',
    sync: '同步', syncRow: '状态', syncBtn: '立即同步', openRow: '书架', openBtn: '打开',
    never: '还没有同步过', last: '上次同步：{at}', lastAdded: '上次同步：{at}，新增 {n} 条', running: '正在同步…', reading: '正在读取 {i} / {n} 本…',
    waiting: '新内容已取回，等你离开书页后写入', auto: '打开 Forsion 时同步一次，之后每 6 小时一次。',
    empty: '微信读书里还没有带划线或想法的书。', adopted: '已接上这份书架。有 {n} 条划线、{b} 本书不在里面，当作你删掉的，没有补。',
    checking: '正在连接…', connected: '已连接。',
    missT: '找不到书架', missFound: '「{was}」不在了，在「{now}」找到了同一份。', missNone: '「{was}」不在了，可能被挪走、改名或删掉了。放回原处再同步，或者重新建一份。',
    useFound: '用找到的这份', recreate: '重新建一份', recreateQ: '重新建一份书架?', recreateM: '会从微信读书重新取全部划线。你在旧书页里写的字不会带过来。',
    adoptT: '发现一份已有的书架', adoptD: '「{now}」是这个插件建的，但这台电脑上没有它的同步记录。接上以后只追加新的划线，现在缺的当作你删掉的，不补。', adopt: '接上这份',
    startT: '还没有连接微信读书', startD: '填一次 API Key，有划线或想法的书就会变成一份书架。', startBtn: '去连接', noVault: '智库还没打开', firstD: '第一次同步会把所有带划线或想法的书取回来。', openIt: '打开书架',
    ask: '微信读书书架需要你确认一下', goto: '去看看', failT: '微信读书没有同步成功',
    'e.no_key': '还没有连接。先填 API Key。', 'e.auth': '微信读书不认这把 API Key，可能过期或填错了。请换一把。', 'e.offline': '连不上微信读书，检查一下网络（{d}）。', 'e.net': '请求没有发出去（{d}）。', 'e.busy': '微信读书现在忙，晚点会再试（{d}）。',
    'e.api': '微信读书返回了错误（{d}）。', 'e.reply': '微信读书返回的内容认不出来（{d}），接口可能改了。', 'e.secret': '系统的加密存储现在读不了，Key 还在。解锁钥匙串后再试。', 'e.secret_save': '系统的加密存储现在用不了，Key 没有保存。',
    'e.ledger': '同步记录读不出来。为了不重复添加，这次没有写任何东西。', 'e.corrupt': '书架文件读不出来，这次没有写任何东西。', 'e.conflict': '书架正在被别处修改，这次没有写进去，下次再试。', 'e.write': '书架没有写进去（{d}）。',
    'e.exists': '「{d}」已经有一个同名文件，没有覆盖它。把它改名后再同步。', 'e.vault': '智库还没打开。先打开一篇笔记，再点同步。', 'e.unsupported': '这里只能看书架，同步要在桌面版 Forsion 的本机智库里做。', 'e.partial': '有 {d} 本书这次没有同步成功，下次再试。', 'e.other': '出了点问题（{d}）。',
  },
  en: {
    title: 'WeRead', cmdSync: 'WeRead: Sync now', cmdOpen: 'WeRead: Open bookshelf',
    connect: 'Connection', keyRow: 'API key', keyDesc: 'Kept only in this computer\'s encrypted storage.', getRow: 'No key yet?', getDesc: 'Open the WeRead Skill page, sign in with your WeRead account, choose "创建 Key" (create), then "复制 Key" (copy), and paste it here.', getBtn: 'Get a key', keySaved: 'Saved. Paste a new one here to replace it.', keyPh: 'Paste your API key', keyPhSaved: 'Saved, leave empty to keep it', save: 'Connect',
    disconnect: 'Disconnect', disconnectRow: 'Disconnect', disconnectDesc: 'Removes the saved key and stops syncing. Your bookshelf stays.',
    sync: 'Sync', syncRow: 'Status', syncBtn: 'Sync now', openRow: 'Bookshelf', openBtn: 'Open',
    never: 'Not synced yet', last: 'Last synced: {at}', lastAdded: 'Last synced: {at}, {n} added', running: 'Syncing…', reading: 'Reading book {i} of {n}…',
    waiting: 'New highlights are ready. They will be added when you leave the book page.', auto: 'Syncs when Forsion opens, then every 6 hours.',
    empty: 'No books with highlights or thoughts in WeRead yet.', adopted: 'Connected to this bookshelf. {n} highlights and {b} books are not in it. They count as deleted by you and were not added.',
    checking: 'Connecting…', connected: 'Connected.',
    missT: 'Bookshelf not found', missFound: '"{was}" is gone. The same bookshelf is at "{now}".', missNone: '"{was}" is gone. It may have been moved, renamed or deleted. Put it back and sync again, or create a new one.',
    useFound: 'Use the one found', recreate: 'Create a new one', recreateQ: 'Create a new bookshelf?', recreateM: 'All highlights are fetched from WeRead again. What you wrote in the old book pages is not carried over.',
    adoptT: 'Found an existing bookshelf', adoptD: '"{now}" was made by this plugin, but this computer has no sync record for it. Once connected, only new highlights are added. Ones missing now count as deleted by you.', adopt: 'Use this one',
    startT: 'WeRead is not connected yet', startD: 'Add your API key once, and the books you highlighted or commented on become a bookshelf.', startBtn: 'Connect', noVault: 'No vault is open', firstD: 'The first sync fetches every book with highlights or thoughts.', openIt: 'Open bookshelf',
    ask: 'Your WeRead bookshelf needs a decision', goto: 'Open settings', failT: 'WeRead did not sync',
    'e.no_key': 'Not connected yet. Add your API key first.', 'e.auth': 'WeRead rejected this API key. It may be expired or mistyped. Use a new one.', 'e.offline': 'Can\'t reach WeRead. Check your network ({d}).', 'e.net': 'The request was not sent ({d}).', 'e.busy': 'WeRead is busy. Forsion will try again later ({d}).',
    'e.api': 'WeRead returned an error ({d}).', 'e.reply': 'WeRead sent something this plugin can\'t read ({d}). The API may have changed.', 'e.secret': 'Encrypted storage can\'t be read right now. Your key is still there. Unlock the keychain and try again.', 'e.secret_save': 'Encrypted storage is not available, so the key was not saved.',
    'e.ledger': 'The sync record can\'t be read. Nothing was written, to avoid adding everything twice.', 'e.corrupt': 'The bookshelf file can\'t be read. Nothing was written.', 'e.conflict': 'Something else keeps changing the bookshelf. Nothing was written. Forsion will try again.', 'e.write': 'The bookshelf was not saved ({d}).',
    'e.exists': 'There is already a file at "{d}". It was not overwritten. Rename it, then sync again.', 'e.vault': 'No vault is open. Open a note first, then sync.', 'e.unsupported': 'You can only view the bookshelf here. Syncing needs Forsion on a computer with a local vault.', 'e.partial': '{d} books did not sync this time. Forsion will try again.', 'e.other': 'Something went wrong ({d}).',
  },
}
const uiLang = () => (ctx.getLocale?.() === 'en' ? 'en' : 'zh')
const t = (key, vars = {}) => (TEXT[uiLang()][key] ?? key).replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''))
const errText = (e) => (TEXT.zh[`e.${e.code}`] ? t(`e.${e.code}`, { d: e.detail }) : t('e.other', { d: e.code || '?' }))

const PERIOD = 6 * 3600_000, TICK = 60_000, SETTLE = 1500
const KEY_PAGE = 'https://weread.qq.com/r/weread-skills'
const KEY = 'api-key', LEDGER = 'ledger.json'
// 几个窗口(主窗口、设置窗口)各跑一份插件:同步靠一把锁只跑一次,状态和请求经 localStorage 传。
const RUN_LOCK = 'forsion-weread-run', EDIT_LOCK = 'forsion-weread-editing'
const LS = { status: 'plugin.weread.status', ask: 'plugin.weread.ask', ack: 'plugin.weread.ack', tried: 'plugin.weread.tried', told: 'plugin.weread.told', cut: 'plugin.weread.cut' }

const off = new AbortController()
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
// 接口和封面共用一道闸。窗口之间不共用,所以留出余量:设置窗口验 Key 时主窗口可能正在同步
const send = core.throttle((u, i) => ctx.net.request(u, i), 4)
const readLs = (k) => { try { return JSON.parse(localStorage.getItem(k) || 'null') } catch { return null } }
const writeLs = (k, v) => { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)) } catch { /* 只影响提示 */ } }
const root = () => ctx.app.vaultRoot?.() || null
const vaultTag = () => (root() ? core.md5(root()).slice(0, 8) : '')
const supported = () => !!(ctx.net && ctx.secrets && ctx.storage && ctx.app.mutateDb && ctx.app.writeFileScoped && ctx.app.listFiles && ctx.app.workFolder && navigator.locks && (ctx.app.vaultKind ?? 'local') === 'local')

// ── 状态 ──────────────────────────────────────────────────────────────────
const pages = new Set()
// 换了智库,上一个智库的结果和待确认项就不作数
const status = () => { const s = readLs(LS.status) || {}; return s.vault && root() && s.vault !== vaultTag() ? {} : s }
const redraw = () => { for (const p of pages) p() }
function setStatus(patch) { writeLs(LS.status, { ...status(), ...patch, vault: vaultTag() }); redraw() }

// ── 书页正在编辑吗 ────────────────────────────────────────────────────────
// 光标在记录页正文里时拿着共享锁;写表前拿独占锁,拿到就说明所有窗口都没人在书页里打字。窗口关掉锁自动放。
let letGo = null
const inRecordPage = (el) => !!(el && el.isContentEditable && el.closest('[role="dialog"]'))
function trackEditing() {
  const busy = !off.signal.aborted && inRecordPage(document.activeElement)
  if (busy && !letGo) {
    const stop = new AbortController()
    let release
    const held = new Promise((r) => { release = r })
    letGo = () => { stop.abort(); release(); letGo = null }
    navigator.locks.request(EDIT_LOCK, { mode: 'shared', signal: stop.signal }, () => held).catch(() => {})
  } else if (!busy && letGo) letGo()
}
async function whenPagesIdle(fn, alive) {
  let told = false
  for (;;) {
    alive()
    const hint = setTimeout(() => { told = true; setStatus({ phase: 'waiting' }) }, 1200)
    let out
    try {
      out = await navigator.locks.request(EDIT_LOCK, { signal: off.signal }, async () => {
        clearTimeout(hint)
        await wait(SETTLE) // 离开前最后几个字要等宿主落盘
        trackEditing()
        if (letGo || (await navigator.locks.query()).pending.some((l) => l.name === EDIT_LOCK && l.mode === 'shared')) return null
        alive()
        return { value: await fn() }
      })
    } finally { clearTimeout(hint) }
    if (out) { if (told) setStatus({ phase: 'running', text: '' }); return out.value }
    await wait(500)
  }
}

// ── 同步 ──────────────────────────────────────────────────────────────────
const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
const join = (dir, name) => (dir ? `${dir}/${name}` : name)

async function readKey() {
  let key
  try { key = await ctx.secrets.get(KEY) } catch { throw core.fail('secret') }
  if (!key) throw core.fail('no_key')
  return key
}
/** 库里像书架的表,和清单里的书重合最多的排最前。 */
async function findShelves(ledger) {
  const ids = new Set(Object.keys(ledger ? ledger.books : {}).map(core.rowId))
  const out = []
  for (const p of await ctx.app.listFiles()) {
    if (!/\.db$/i.test(p)) continue
    const text = await ctx.app.readFile(p)
    if (!text || !text.includes('"wr-')) continue
    try { const d = core.parseShelf(text); if (core.isShelf(d)) out.push({ p, n: d.rows.filter((r) => ids.has(r.id)).length }) } catch { /* 读不懂的表不是候选 */ }
  }
  return out.sort((a, b) => b.n - a.n).map((x) => x.p)
}

/** 一次同步。mode:auto / manual / adopt(接上已有书架)/ relink(书架挪了地方)/ recreate(重建)。 */
async function sync(mode, arg) {
  const home = root()
  if (!home) throw core.fail('vault')
  const began = Date.now()
  const alive = () => { if (off.signal.aborted || root() !== home || readLs(LS.cut) >= began) throw core.fail('stopped') }
  const store = ctx.storage.vault()
  if (!store) throw core.fail('vault')
  const save = async (l) => { alive(); await store.write(LEDGER, JSON.stringify(l)) }
  const key = await readKey()

  let ledgerText
  try { ledgerText = await store.readText(LEDGER) } catch { throw core.fail('ledger') }
  let ledger = mode === 'recreate' ? null : core.parseLedger(ledgerText)
  if (ledger && mode === 'relink') { ledger.dbPath = arg; core.parseShelf(await ctx.app.readFile(arg)) }
  let shelf = null
  if (ledger) {
    const text = await ctx.app.readFile(ledger.dbPath)
    alive()
    if (text !== null) shelf = core.parseShelf(text)
    if (shelf && !ledger.creating && !core.isShelf(shelf) && Object.keys(ledger.books).length) shelf = null // 同一个位置换成了别的表
    if (!shelf && !ledger.creating) throw Object.assign(core.fail('missing'), { ask: { kind: 'missing', was: ledger.dbPath, now: (await findShelves(ledger))[0] || '' } })
    if (ledger.creating && shelf && !core.isShelf(shelf)) throw core.fail('exists', ledger.dbPath)
    if (ledger.creating && !shelf) ledger = null // 上次停在建书架之前:什么都没留下,重新来
  }
  if (!ledger && mode !== 'recreate' && mode !== 'adopt') {
    const found = await findShelves()
    if (found.length) throw Object.assign(core.fail('adopt'), { ask: { kind: 'adopt', now: found[0] } })
  }
  if (mode === 'adopt') { ledger = null; shelf = core.parseShelf(await ctx.app.readFile(arg)) }
  const lang = ledger ? ledger.lang : mode === 'adopt' ? core.shelfLang(shelf, uiLang()) : uiLang()
  if (ledger && shelf) {
    // 上次写完没来得及记:先对一遍账
    const left = Object.keys(ledger.books).filter((id) => ledger.books[id].next || ledger.books[id].fresh)
    if (left.length) ledger = core.confirm(shelf, left.map((bookId) => ({ bookId, items: [], labels: {} })), ledger, lang).ledger
    delete ledger.creating
  }

  // 取数。shapes 只记字段名和类型,errors 只记接口名、代号和次数,都不记内容
  const shapes = {}, hosts = {}, errors = {}
  const call = core.gateway(send, key, { sleep: wait, alive, onShape: (api, data) => { shapes[api] ??= core.shapeOf(data) }, onFail: (api, e) => { const k = `${api} ${e.code} ${e.detail}`; errors[k] = (errors[k] || 0) + 1 } })
  const failed = []
  try {
    const all = await core.fetchNotebooks(call)
    for (const b of all) { try { const u = new URL(b.cover); (hosts[u.hostname] ??= {}).books = (hosts[u.hostname].books || 0) + 1 } catch { /* 没有封面 */ } }
    const whole = mode !== 'auto' || !ledger
    const rows = new Set((shelf ? shelf.rows : []).map((r) => r.id))
    const gone = (b) => ledger && ledger.books[b.bookId] && !ledger.books[b.bookId].fresh && !rows.has(core.rowId(b.bookId))
    const books = all.filter((b) => !gone(b))
    const got = []
    let i = 0
    const worker = async () => {
      for (let b; (b = books[i++]);) {
        setStatus({ phase: 'running', text: 'reading', i: Math.min(i, books.length), n: books.length })
        const known = ledger ? ledger.books[b.bookId] : null
        const need = whole || !known || known.fresh || !b.sig || known.sig !== b.sig
        try {
          const [progress, info, notes] = await Promise.all([call('/book/getprogress', { bookId: b.bookId }), need ? call('/book/info', { bookId: b.bookId }) : null, need ? core.fetchNotes(call, b.bookId) : null])
          got.push({ b, known, progress: progress.book, info, notes })
        } catch (e) {
          // 第一次要么全有要么不建;之后接口报错或返回认不出时只跳过这一本,断网和 Key 失效停下整次
          if (!ledger || (e.code !== 'api' && e.code !== 'reply')) { i = books.length; throw e }
          failed.push(b.bookId)
        }
      }
    }
    await Promise.all([worker(), worker(), worker()])
    alive()

    got.sort((x, y) => books.indexOf(x.b) - books.indexOf(y.b))
    const plans = []
    for (const g of got) {
      const items = g.notes ? g.notes.items : []
      if (!g.known && !items.length) continue // 只有书签之类,没有划线和想法
      const fresh = items.filter((it) => !g.known || !it.ids.some((k) => g.known.done[k]))
      const place = core.placeChapters(fresh, g.notes ? g.notes.chapters : new Map(), g.known ? g.known.chapters : {}, lang)
      const row = shelf ? shelf.rows.find((x) => x.id === core.rowId(g.b.bookId)) : null
      const plan = { bookId: g.b.bookId, cover: g.b.cover, items: fresh, ...place, base: row && g.known ? core.baseOf(row.body ?? '', items.filter((it) => !fresh.includes(it)), place.labels, lang) : {}, cells: core.cellsOf(g.b, g.progress, g.info, lang), sig: g.notes && g.notes.whole ? g.b.sig : '' }
      // 接上书架那次微信读书没列出这本,现在又有了:先建清单,下次起才追加
      if (ledger && row && !g.known) adoptBook(ledger, plan, row, lang)
      else plans.push(plan)
    }

    if (mode === 'adopt') return await adopt(arg, shelf, plans, lang, save)
    const dbPath = ledger ? ledger.dbPath : join(ctx.app.workFolder(), `${core.WORDS[lang].shelf}.db`)
    if (!ledger && !plans.length) return { empty: true }
    if (!ledger && (await ctx.app.readFile(dbPath)) !== null) throw core.fail('exists', dbPath)
    await fetchCovers(plans, ledger, shelf, dirOf(dbPath), lang, hosts, alive)

    const next = ledger || { ...core.emptyLedger(dbPath, lang), creating: true }
    for (const p of plans) {
      const book = (next.books[p.bookId] ??= { ...core.freshBook(), fresh: true })
      book.next = core.intend(book, p, shelf ? shelf.rows.find((x) => x.id === core.rowId(p.bookId)) : null)
    }
    const total = plans.reduce((n, p) => n + p.items.length, 0)

    if (!ledger) {
      await save(next)
      alive()
      if (!(await ctx.app.writeFileScoped(dbPath, JSON.stringify(core.newShelf(plans, lang), null, 2), home, { create: true }))) {
        // 刚好有人在这里放了同名文件:把清单退回原样,免得下次把它当成自己建的
        if (ledgerText === null) await store.remove(LEDGER); else await store.write(LEDGER, ledgerText)
        throw core.fail('exists', dbPath)
      }
      const back = core.confirm(core.parseShelf(await ctx.app.readFile(dbPath)), plans, next, lang, true)
      delete back.ledger.creating
      await save(back.ledger)
      if (back.missing.length) throw core.fail('partial', String(back.missing.length))
      return { added: total }
    }

    let now = next, todo = plans
    if (core.applyPlans(shelf, plans, now, lang)) {
      await save(now)
      // 写完可能立刻被界面里还没落盘的旧正文盖掉,所以读回来对账,没进去的再来
      for (let tryNo = 0; todo.length && tryNo < 3; tryNo++) {
        // 回调里再看一眼智库是为了刹车:换了库就一个字不写,后面的 alive() 会停住整次同步
        const r = await whenPagesIdle(() => ctx.app.mutateDb(now.dbPath, (db) => (root() === home ? core.applyPlans(db, todo, now, lang) : null)), alive)
        if (!r.ok) throw core.fail(r.corrupt ? 'corrupt' : r.conflict ? 'conflict' : 'write', r.error && !r.corrupt && !r.conflict ? String(r.error).slice(0, 80) : '')
        await wait(SETTLE)
        alive()
        const text = await ctx.app.readFile(now.dbPath)
        if (text === null) throw core.fail('write', 'missing')
        const before = now
        const back = core.confirm(core.parseShelf(text), todo, now, lang, true)
        now = back.ledger
        todo = todo.filter((p) => back.missing.includes(p.bookId))
        for (const p of todo) now.books[p.bookId].next = before.books[p.bookId].next
        await save(now)
      }
      if (todo.length) throw core.fail('partial', String(todo.length))
    } else {
      now = core.confirm(shelf, plans, now, lang).ledger
      await save(now)
    }
    if (failed.length) throw core.fail('partial', String(failed.length))
    return { added: total }
  } finally {
    ctx.storage.write('diagnostics.json', JSON.stringify({ at: new Date(Date.now()).toISOString(), shapes, covers: hosts, errors }, null, 2)).catch(() => {})
  }
}

/** 给书架里已有、清单里没有的一本书建清单:微信读书里现有的全部算同步过,缺的当作用户删掉的,不补。返回缺几条。 */
function adoptBook(ledger, p, row, lang) {
  const book = (ledger.books[p.bookId] = core.freshBook())
  if (!row) return 0
  const { have, todo } = core.split(row.body ?? '', p, lang)
  for (const it of p.items) for (const k of it.ids) book.done[k] = 1
  for (const it of have) book.chapters[it.chapter] = p.labels[it.chapter]
  for (const [id, v] of Object.entries(p.cells)) if (core.same(row.cells[id], v)) book.cells[id] = v ?? null
  if (p.sig) book.sig = p.sig
  return todo.length
}
async function adopt(path, shelf, plans, lang, save) {
  const l = core.emptyLedger(path, lang)
  let lost = 0, books = 0
  for (const p of plans) {
    const row = shelf.rows.find((r) => r.id === core.rowId(p.bookId))
    if (!row) books++
    lost += adoptBook(l, p, row, lang)
  }
  await save(l)
  return { adopted: { n: lost, b: books } }
}

/** 封面存进书架旁边的文件夹,格子里写相对路径。取不到就没有封面,不算同步失败。 */
async function fetchCovers(plans, ledger, shelf, dir, lang, hosts, alive) {
  const blocked = new Set()
  for (const p of plans) {
    const known = ledger ? ledger.books[p.bookId] : null
    const row = shelf ? shelf.rows.find((r) => r.id === core.rowId(p.bookId)) : null
    if ((row && row.cells.cover) || (known && known.cells.cover) || !/^https:\/\//.test(p.cover || '')) continue
    if (row && known && !known.fresh && !core.owns(known, 'cover', row.cells.cover)) continue // 用户清掉的封面
    let host = ''
    try {
      const big = p.cover.replace('/s_', '/t7_')
      host = new URL(big).hostname
      if (blocked.has(host)) continue
      let res = await send(big, { timeoutMs: 20_000 }, alive)
      if (res.status !== 200 && big !== p.cover) res = await send(p.cover, { timeoutMs: 20_000 }, alive) // 没有大图就用列表里的小图
      const b = res.bytes
      const ext = b[0] === 0xff && b[1] === 0xd8 ? 'jpg' : b[0] === 0x89 && b[1] === 0x50 ? 'png' : b[0] === 0x52 && b[8] === 0x57 ? 'webp' : ''
      hosts[host] = { ...(hosts[host] || {}), [ext ? 'ok' : `HTTP ${res.status}`]: ((hosts[host] || {})[ext ? 'ok' : `HTTP ${res.status}`] || 0) + 1 }
      if (res.status !== 200 || !ext) continue
      const rel = `${core.WORDS[lang].covers}/${core.rowId(p.bookId).slice(3)}.${ext}`
      const had = await ctx.app.readBytes(join(dir, rel)) // 已经有同名文件就用它,不覆盖
      alive()
      if (!had) await ctx.app.writeBytes(join(dir, rel), b)
      p.cells.cover = rel
    } catch (e) {
      alive()
      if (e && e.code === 'net_domain_not_declared') {
        blocked.add(host)
        const to = (/^([\w.-]+) is not in/.exec(e.message || '') || [])[1] // 声明过的域名可能跳转到没声明的
        if (to && to !== host) hosts[host] = { ...(hosts[host] || {}), to }
      }
      hosts[host] = { ...(hosts[host] || {}), [(e && e.code) || 'error']: 1 }
    }
  }
}

/** 跑一次,把结果写进状态;失败提示一条。同一时刻只有一个窗口在跑。 */
async function run(mode, arg) {
  if (!supported()) { if (mode !== 'auto') setStatus({ phase: 'error', code: 'unsupported', detail: '' }); return }
  await navigator.locks.request(RUN_LOCK, { ifAvailable: true }, async (lock) => {
    if (!lock || off.signal.aborted) return
    writeLs(LS.tried, { at: Date.now(), vault: vaultTag() })
    setStatus({ phase: 'running', text: '', ask: null })
    try {
      const r = await sync(mode, arg)
      writeLs(LS.told, null)
      setStatus({ phase: 'ok', at: Date.now(), added: r.added || 0, note: r.empty ? 'empty' : r.adopted ? 'adopted' : '', ...(r.adopted || {}) })
    } catch (e) {
      const code = e && e.code
      if (code === 'stopped' || off.signal.aborted) { setStatus({ phase: 'idle' }); return }
      if (!code) console.error('[weread]', e && e.name, e && e.message)
      const err = code ? e : core.fail('other', String((e && e.name) || 'error'))
      setStatus({ phase: e.ask ? 'ask' : 'error', code: err.code, detail: err.detail, ask: e.ask || null })
      if (code === 'no_key' && mode === 'auto') return
      if (mode === 'auto' && readLs(LS.told) === `${vaultTag()}/${err.code}`) return // 同一个毛病自动同步只说一次,好了再重新算
      writeLs(LS.told, `${vaultTag()}/${err.code}`)
      const act = ctx.app.openSettings ? { action: { label: t('goto'), run: () => ctx.app.openSettings('plugin-settings') } } : {}
      ctx.notify?.(e.ask ? t('ask') : errText(err), { level: 'warning', title: e.ask ? undefined : t('failT'), key: 'weread', ...act })
    }
  })
}

// ── 窗口之间传话 ──────────────────────────────────────────────────────────
// 设置在单独的窗口里,关掉它,在它里面跑的同步就断了。所以先请开着同一个智库的窗口去做,700ms 没人应再自己来。
function handle(kind, arg) {
  if (kind === 'open') return openShelf()
  return run(kind, arg)
}
async function ask(kind, arg) {
  const id = `${Date.now()}-${Math.random()}`
  writeLs(LS.ask, { id, kind, arg, vault: vaultTag() })
  await wait(700)
  if (readLs(LS.ack) === id || off.signal.aborted) return
  if (root()) handle(kind, arg)
  else setStatus({ phase: 'error', code: 'vault', detail: '' })
}
function onStorage(e) {
  if (e.key === LS.status) redraw()
  if (e.key !== LS.ask || !e.newValue || !root()) return
  const m = readLs(LS.ask)
  if (!m || (m.vault && m.vault !== vaultTag())) return // 别的智库的窗口发来的
  writeLs(LS.ack, m.id)
  handle(m.kind, m.arg)
}
async function openShelf() {
  try {
    const l = core.parseLedger(await ctx.storage.vault().readText(LEDGER))
    if (l && (await ctx.app.readFile(l.dbPath)) !== null) ctx.app.openFile(l.dbPath)
    else ctx.notify?.(l ? t('missNone', { was: l.dbPath }) : t('never'), { key: 'weread' })
  } catch (e) { ctx.notify?.(errText(e && e.code ? e : { code: 'vault' }), { level: 'warning', key: 'weread' }) }
}

/** 状态那一行字。设置页和 Space 共用。 */
function statusLine(s) {
  const at = s.at && new Date(s.at).toLocaleString(uiLang() === 'zh' ? 'zh-CN' : 'en-US', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  if (s.phase === 'running') return s.text === 'reading' ? t('reading', s) : t('running')
  if (s.phase === 'waiting') return t('waiting')
  if (s.phase === 'error') return errText(s)
  if (s.note) return t(s.note, s)
  return at ? t(s.added ? 'lastAdded' : 'last', { at, n: s.added }) : t('never')
}

// ── Space ─────────────────────────────────────────────────────────────────
/** 书架在就把这个标签就地换成它(宿主的多维表);不在就说明缺什么。 */
function mountShelf(el, view) {
  const main = !view || view.surface === undefined || view.surface === 'main'
  let gone = false, turn = 0, shown = '', empty = null, jumped = false
  const show = (title, line, label, run) => {
    const key = JSON.stringify([title, line, label])
    if (key === shown) return
    shown = key
    empty?.dispose()
    empty = ctx.ui.mountEmptyState(el, { icon: 'book-open', title, line, ...(label ? { action: { label, run } } : {}) })
  }
  const settings = () => ctx.app.openSettings('plugin-settings')
  const draw = async () => {
    const my = ++turn
    if (!supported() && root()) return show(t('title'), t('e.unsupported'))
    if (!root()) return show(t('noVault'), t('e.vault'))
    const s = status()
    let ledger = null, there = false, saved = false
    // 读不到就按没有显示,这里只看不写
    try { ledger = core.parseLedger(await ctx.storage.vault().readText(LEDGER)) } catch { /* 同步时会报 */ }
    try { there = !!ledger && !ledger.creating && (await ctx.app.readFile(ledger.dbPath)) !== null } catch { /* 同上 */ }
    try { saved = await ctx.secrets.has(KEY) } catch { saved = true }
    if (gone || my !== turn) return
    if (there) {
      show(t('title'), statusLine(s), t('openIt'), () => ctx.app.openFile(ledger.dbPath))
      // 只在这个标签正显示着时换,免得把别的标签顶掉;换过一次又回到这里就留着按钮
      if (main && !jumped && el.isConnected && el.getClientRects().length) { jumped = true; ctx.app.openFile(ledger.dbPath) }
      return
    }
    if (s.phase === 'ask') return show(t('ask'), '', t('goto'), settings)
    if (s.phase === 'running' || s.phase === 'waiting') return show(t('running'), s.text === 'reading' ? statusLine(s) : '')
    if (!saved) return show(t('startT'), t('startD'), t('startBtn'), settings)
    if (s.phase === 'error' && s.code !== 'no_key') return show(t('failT'), errText(s), t(s.code === 'auth' ? 'goto' : 'syncBtn'), s.code === 'auth' ? settings : () => ask('manual'))
    if (ledger && !ledger.creating) return show(t('missT'), t('missNone', { was: ledger.dbPath }), t('syncBtn'), () => ask('manual'))
    show(t('never'), s.note === 'empty' ? t('empty') : t('firstD'), t('syncBtn'), () => ask('manual'))
  }
  pages.add(draw)
  draw()
  const seen = typeof IntersectionObserver === 'function' ? new IntersectionObserver((x) => { if (x.some((e) => e.isIntersecting)) draw() }) : null
  seen?.observe(el)
  const offLocale = ctx.subscribeLocale?.(draw)
  return () => { gone = true; pages.delete(draw); seen?.disconnect(); offLocale?.(); empty?.dispose() }
}

// ── 设置页 ────────────────────────────────────────────────────────────────
function mountSettings(page) {
  let saved = null, keyMsg = '', gone = false
  const draw = () => {
    if (gone) return
    if (!supported() && !(ctx.net && ctx.secrets)) { page.update({ state: { kind: 'empty', title: t('title'), desc: t('e.unsupported') } }); return }
    const s = status(), busy = s.phase === 'running' || s.phase === 'waiting'
    const groups = [{
      id: 'key', title: t('connect'), items: [
        { type: 'input', id: 'key', inputType: 'password', title: t('keyRow'), desc: keyMsg || (saved ? t('keySaved') : t('keyDesc')), placeholder: saved ? t('keyPhSaved') : t('keyPh'), button: { label: t('save'), kind: 'primary', onClick: connect } },
        ...(saved ? [{ type: 'button', id: 'off', title: t('disconnectRow'), desc: t('disconnectDesc'), buttons: [{ label: t('disconnect'), onClick: disconnect }] }] : []),
        { type: 'button', id: 'get', title: t('getRow'), desc: t('getDesc'), buttons: [{ label: t('getBtn'), onClick: () => { window.open(KEY_PAGE, '_blank') } }] },
      ],
    }]
    if (s.phase === 'ask' && s.ask) {
      const a = s.ask, again = { label: t('recreate'), confirm: { title: t('recreateQ'), message: t('recreateM'), confirmLabel: t('recreate'), danger: false }, onClick: () => ask('recreate') }
      groups.push({
        id: 'ask', title: a.kind === 'adopt' ? t('adoptT') : t('missT'), items: [{
          type: 'button', id: 'ask', title: a.now || a.was, desc: a.kind === 'adopt' ? t('adoptD', a) : t(a.now ? 'missFound' : 'missNone', a),
          buttons: a.kind === 'adopt' ? [{ label: t('adopt'), kind: 'primary', onClick: () => ask('adopt', a.now) }] : [...(a.now ? [{ label: t('useFound'), kind: 'primary', onClick: () => ask('relink', a.now) }] : []), again],
        }],
      })
    }
    groups.push({
      id: 'sync', title: t('sync'), desc: t('auto'), items: [
        { type: 'button', id: 'sync', title: t('syncRow'), desc: s.phase === 'ask' ? t('ask') : statusLine(s), buttons: [{ label: t('syncBtn'), disabled: busy || !saved, onClick: () => ask('manual') }] },
        { type: 'button', id: 'open', title: t('openRow'), buttons: [{ label: t('openBtn'), onClick: () => ask('open') }] },
      ],
    })
    page.update({ groups })
  }
  async function connect(value) {
    const key = String(value || '').trim()
    if (!key) return
    keyMsg = t('checking'); draw()
    try {
      const call = core.gateway(send, key, { sleep: wait, retries: 1, onShape() {}, alive() { if (off.signal.aborted) throw core.fail('stopped') } })
      await call('/user/notebooks', { count: 1 })
      writeLs(LS.cut, null)
      try { await ctx.secrets.set(KEY, key) } catch { throw core.fail('secret_save') }
      saved = true; keyMsg = t('connected'); redraw()
      ask('manual')
    } catch (e) { keyMsg = errText(e && e.code ? e : { code: 'other', detail: '' }); draw() }
  }
  async function disconnect() {
    try { await ctx.secrets.delete(KEY); writeLs(LS.cut, Date.now()); saved = false; keyMsg = ''; redraw() } catch { keyMsg = t('e.secret') }
    draw()
  }
  pages.add(draw)
  draw()
  ctx.secrets?.has(KEY).then((v) => { saved = v; draw() }, () => { keyMsg = t('e.secret'); draw() })
  // 跑着的窗口被关掉时状态会停在「正在同步」,没人拿着锁就收回来
  navigator.locks?.query().then((q) => { if (!q.held.some((l) => l.name === RUN_LOCK) && ['running', 'waiting'].includes(status().phase)) setStatus({ phase: 'idle' }) })
  const offLocale = ctx.subscribeLocale?.(draw)
  return () => { gone = true; pages.delete(draw); offLocale?.() }
}

// ── 装上 ──────────────────────────────────────────────────────────────────
ctx.registerSettingsPage?.({ title: () => t('title'), keywords: 'weread wechat reading 微信读书 划线 书架 highlights', mount: mountSettings })
if (ctx.registerView && ctx.ui?.mountEmptyState) ctx.registerView({ id: 'shelf', title: t('title'), icon: 'book-open', mount: mountShelf, singleton: true })
ctx.registerCommand({ id: 'weread.sync', title: () => t('cmdSync'), run: () => ask('manual') })
ctx.registerCommand({ id: 'weread.open', title: () => t('cmdOpen'), run: () => ask('open') })

let timer, opened = ''
function tick() {
  if (off.signal.aborted) return
  timer = setTimeout(tick, root() ? TICK : 3000) // 智库是打开笔记时才恢复的,没恢复前勤看一眼
  trackEditing()
  if (!root() || !supported()) return
  const last = readLs(LS.tried)
  const since = last && last.vault === vaultTag() ? Date.now() - last.at : Infinity
  const first = opened !== root()
  opened = root()
  if (first) redraw()
  // 新开一个小窗口也会走到这里,刚同步过就不再来
  if (first ? since > 2 * TICK : since >= PERIOD) run('auto')
}
if (navigator.locks) {
  document.addEventListener('focusin', trackEditing, { capture: true, signal: off.signal })
  document.addEventListener('focusout', () => setTimeout(trackEditing, 0), { capture: true, signal: off.signal })
  window.addEventListener('storage', onStorage, { signal: off.signal })
  tick()
}

return () => {
  off.abort()
  clearTimeout(timer)
  if (letGo) letGo()
  pages.clear()
}
