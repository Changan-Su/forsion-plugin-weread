// 假的微信读书网关:字段照开源项目 weread2notion 的用法来,内容全是编的(诗句是公版)。
// 单测和真界面台架共用。没有 import / export,台架把它原样拼进插件代码里。
function makeWeread(n = 2) {
  const POEMS = ['我欲乘风归去,又恐琼楼玉宇,高处不胜寒。', '人有悲欢离合,月有阴晴圆缺,此事古难全。', '竹杖芒鞋轻胜马,谁怕?一蓑烟雨任平生。', '回首向来萧瑟处,归去,也无风雨也无晴。', '小舟从此逝,江海寄余生。', '大江东去,浪淘尽,千古风流人物。']
  const w = { books: [], calls: [], offline: false, status: 200, errcode: {}, hook: null, coverError: '', nextId: 1, flying: 0, peak: 0 }
  w.addBook = (id, title, extra = {}) => {
    const b = { bookId: id, title, author: '测试作者', cover: `https://cdn.example.com/weread/cover/${id}/s_${id}.jpg`, sort: 1700000000 + w.books.length, progress: 42, time: 16140, finish: undefined, rating: 930, chapters: [{ chapterUid: 1, chapterIdx: 1, level: 1, title: '第一章' }, { chapterUid: 2, chapterIdx: 2, level: 1, title: '第二章' }, { chapterUid: 3, chapterIdx: 3, level: 1, title: '第三章' }], marks: [], reviews: [], ...extra }
    w.books.push(b)
    return b
  }
  w.mark = (b, chapterUid, pos, markText) => { const m = { bookmarkId: `${b.bookId}_${chapterUid}_${w.nextId++}`, bookId: b.bookId, chapterUid, range: `${pos}-${pos + 9}`, markText, createTime: 1700000000 }; b.marks.push(m); b.sort += 1000; return m }
  w.think = (b, chapterUid, pos, content, abstract = '', type = 1) => { const r = { reviewId: `r${w.nextId++}`, type, content, ...(type === 1 ? { chapterUid, range: `${pos}-${pos + 9}`, abstract } : {}) }; b.reviews.push({ reviewId: r.reviewId, review: r }); b.sort += 1000; return r }
  for (let i = 0; i < n; i++) {
    const b = w.addBook(String(10001 + i), `测试书 ${i + 1}`)
    w.mark(b, 2, 100, POEMS[2]); w.mark(b, 1, 50, POEMS[1]); w.mark(b, 1, 10, POEMS[0]); w.think(b, 1, 55, '先说道理,再说愿望。', POEMS[1])
  }
  const page = (list, start, count) => ({ part: list.slice(start, start + count), more: start + count < list.length ? 1 : 0 })
  const api = {
    '/user/notebooks': (p) => { const l = [...w.books].sort((a, b) => b.sort - a.sort); const s = p.lastSort === undefined ? 0 : l.findIndex((b) => b.sort === p.lastSort) + 1; const r = page(l, s, p.count); return { hasMore: r.more, books: r.part.map((b) => ({ bookId: b.bookId, sort: b.sort, noteCount: b.marks.length, reviewCount: b.reviews.length, bookmarkCount: 0, book: { bookId: b.bookId, title: b.title, author: b.author, cover: b.cover } })) } },
    '/book/bookmarklist': (p) => ({ updated: w.book(p.bookId).marks, chapters: [] }),
    '/review/list/mine': (p) => { const r = page(w.book(p.bookid).reviews, p.synckey, p.count); return { hasMore: r.more, synckey: p.synckey + p.count, reviews: r.part } },
    '/book/chapterinfo': (p) => ({ chapters: w.book(p.bookId).chapters }),
    '/book/info': (p) => ({ newRating: w.book(p.bookId).rating, isbn: '' }),
    '/book/getprogress': (p) => { const b = w.book(p.bookId); return { book: { progress: b.progress, recordReadingTime: 0, readingTime: b.time, finishTime: b.finish, updateTime: 1 } } },
  }
  w.book = (id) => w.books.find((b) => b.bookId === id)
  const reply = (status, bytes) => ({ status, headers: {}, bytes, url: '', text: () => new TextDecoder().decode(bytes), json() { return JSON.parse(this.text()) } })
  const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAFElEQVR4nGNkaGBgYGBgYmBgYIBRAAWCAJGBqGoQAAAAAElFTkSuQmCC'), (c) => c.charCodeAt(0))
  // 真宿主每个插件最多 8 个请求同时在飞,多出来的当场拒绝,错误码和断网一样
  w.request = async (url, init) => {
    if (w.flying >= 8) throw Object.assign(new Error('too many concurrent requests (at most 8 per plugin)'), { code: 'net_failed' })
    w.peak = Math.max(w.peak, ++w.flying)
    try { await new Promise((r) => setTimeout(r, 1)); return await w.answer(url, init) } finally { w.flying-- }
  }
  w.answer = async (url, init = {}) => {
    if (w.offline) throw Object.assign(new Error('offline'), { code: 'net_failed' })
    if (!url.startsWith('https://i.weread.qq.com/')) { if (w.coverError) throw Object.assign(new Error('x'), { code: w.coverError }); w.calls.push({ cover: url, auth: init.headers && init.headers.Authorization }); if (w.noBig && url.includes('/t7_')) return reply(404, new Uint8Array(0)); return reply(200, w.cover ? w.cover(url) : PNG) }
    const body = JSON.parse(init.body), name = body.api_name
    w.calls.push({ api: name, body, auth: init.headers.Authorization })
    if (w.hook) await w.hook(name, body)
    if (w.key && init.headers.Authorization !== `Bearer ${w.key}`) return reply(401, new TextEncoder().encode('{}'))
    if (w.status !== 200) return reply(w.status, new TextEncoder().encode('oops'))
    const code = w.errcode[name] || w.errcode[`${name}:${body.bookId ?? body.bookid}`]
    return reply(200, new TextEncoder().encode(JSON.stringify(code ? { errcode: code, errmsg: 'x' } : { ...api[name](body), upgrade_info: { message: '有新版本' } })))
  }
  return w
}
