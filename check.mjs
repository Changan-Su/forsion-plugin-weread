/**
 * 微信读书插件自检:node check.mjs
 * 假网关 + 假宿主跑真的 main.js。六条「会丢用户内容」的规矩(R1–R6)每条都有用例,另有翻页、断网、Key 失效、重复同步、中途崩溃。
 * 真宿主里「边打字边同步」由 test/ui.cjs 看。
 */
import { strict as A } from 'node:assert'
import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SRC, core, makeHost, makeWeread, sleep } from './test/fake-host.mjs'

const only = process.argv[2]
let bad = 0, ran = 0
async function test(name, fn) {
  if (only && !name.includes(only)) return
  ran++
  try { await fn(); console.log('ok  ', name) } catch (e) { bad++; console.log('FAIL', name, '\n     ', String(e.stack || e).split('\n').slice(0, 6).join('\n      ')) }
}
const all = [], T = (n, f) => all.push([n, f])
const count = (s, x) => s.split(x).length - 1
const ID = 'wr-10001'
const synced = async (n = 2, o) => { const w = makeWeread(n), h = makeHost(w, o); const s = await h.session(); A.equal(s.phase, 'ok', JSON.stringify(s)); return { w, h } }
/** 除了新加的块,原来每一个字都按原顺序在。 */
const keeps = (before, after) => { let i = 0; for (const ch of after) if (ch === before[i]) i++; return i === before.length }

T('首次同步:列、视图、行、书页都对', async () => {
  const { h } = await synced()
  const d = h.db()
  A.deepEqual(d.columns.map((c) => `${c.id}:${c.name}:${c.type}`), ['title:书名:text', 'cover:封面:file', 'status:状态:select', 'time:时长:text', 'progress:进度:number', 'finished:读完:date', 'author:作者:text', 'rating:评分:number', 'url:链接:url'])
  A.equal(d.columns.find((c) => c.id === 'progress').unitSuffix, '%')
  A.deepEqual(d.views.map((v) => [v.type, v.hidden]), [['gallery', ['author', 'rating', 'url']], ['table', undefined]])
  const r = h.row(ID)
  A.deepEqual({ ...r.cells, url: '' }, { title: '测试书 1', cover: '封面/10001.png', status: '在读', time: '4时29分', progress: 42, author: '测试作者', rating: 9.3, url: '' })
  A.ok(h.vault.has('Plugins/weread/封面/10001.png'))
  A.equal(r.body, '## 我的笔记\n\n\n\n## 划线与想法\n\n### 第一章\n\n> [!quote|〰️] 我欲乘风归去,又恐琼楼玉宇,高处不胜寒。\n\n> [!quote|〰️] 人有悲欢离合,月有阴晴圆缺,此事古难全。\n\n> [!note|✍️] 先说道理,再说愿望。\n\n### 第二章\n\n> [!quote|〰️] 竹杖芒鞋轻胜马,谁怕?一蓑烟雨任平生。\n')
  A.equal(h.notes.length, 0, '成功不弹提示')
})
T('英文界面首次同步:文件名、列名、小节名是英文,之后换语言不改名', async () => {
  const w = makeWeread(1), h = makeHost(w, { locale: 'en', shelf: 'Plugins/weread/Bookshelf.db' })
  await h.session()
  A.equal(h.db().columns[0].name, 'Title'); A.match(h.row(ID).body, /## My notes[\s\S]*## Highlights and thoughts/); A.equal(h.row(ID).cells.time, '4h 29m')
  h.locale = 'zh'; w.mark(w.books[0], 3, 1, '新的一句'); await h.session()
  A.equal([...h.vault.keys()].filter((k) => k.endsWith('.db')).length, 1); A.equal(count(h.row(ID).body, 'Highlights and thoughts'), 1); A.match(h.row(ID).body, /### 第三章\n\n> \[!quote\|〰️\] 新的一句/)
})
T('翻页:150 本书、一本 230 条想法都取全', async () => {
  const w = makeWeread(150); for (let i = 0; i < 230; i++) w.think(w.books[0], 3, i, `第${i}条想法`)
  const h = makeHost(w); await h.session()
  A.equal(h.db().rows.length, 150); A.equal(count(h.row(ID).body, '[!note|'), 231)
  A.equal(w.calls.filter((c) => c.api === '/user/notebooks').length, 2)
  A.ok(w.peak <= 4, `同时在飞 ${w.peak} 个,宿主到 8 个就拒绝`)
})
T('偶尔有请求没发出去:重试后照样建出完整书架,诊断里只记代号', async () => {
  const w = makeWeread(12); let n = 0; w.hook = () => { if (++n % 7 === 0) throw Object.assign(new Error('net::ERR_CONNECTION_RESET https://secret.example'), { code: 'net_failed' }) }
  const h = makeHost(w); A.equal((await h.session()).phase, 'ok'); A.equal(h.db().rows.length, 12)
  const d = h.appData.get('diagnostics.json'); A.ok(d.includes('offline ERR_CONNECTION_RESET')); A.ok(!d.includes('secret.example'))
})
T('时长认 readingTime,也认 recordReadingTime;没有大图时用小图', async () => {
  A.equal(core.cellsOf({ bookId: '1' }, { recordReadingTime: 0, readingTime: 5400 }, null, 'zh').time, '1时30分'); A.equal(core.cellsOf({ bookId: '1' }, { recordReadingTime: 60 }, null, 'zh').time, '1分'); A.equal(core.cellsOf({ bookId: '1' }, { recordReadingTime: 0 }, null, 'zh').time, undefined)
  const w = makeWeread(1); w.noBig = true; const h = makeHost(w); await h.session(); A.ok(h.row(ID).cells.cover)
})
T('Space:没 Key 去连接,同步完换成书架;看不见时不抢标签', async () => {
  const w = makeWeread(2), h = makeHost(w); h.secrets.clear(); const p = h.boot(); await h.idle()
  let seen = false; const el = { isConnected: true, getClientRects: () => (seen ? [1] : []) }, off = h.view.mount(el, { surface: 'main' })
  await sleep(10); A.equal(el.empty.title, '还没有连接微信读书'); el.empty.action.run(); A.deepEqual(h.opened, ['settings:plugin-settings'])
  h.secrets.set('api-key', 'SECRET-KEY-123'); p.ctx.commands['weread.sync'].run(); await sleep(8); await h.idle(); await sleep(10)
  A.equal(el.empty.action.label, '打开书架'); A.equal(h.opened.length, 1, '看不见时不跳'); off()
  seen = true; const off2 = h.view.mount(el, { surface: 'main' }); await sleep(10); A.deepEqual(h.opened.slice(1), [h.shelf]); off2()
  h.vault.delete(h.shelf); const off3 = h.view.mount(el, { surface: 'main' }); await sleep(10); A.equal(el.empty.title, '找不到书架'); A.equal(h.opened.length, 2); off3(); p.stop()
})
T('重复同步:不产生重复行,文件一个字节不变', async () => {
  const { h } = await synced(3)
  const before = h.vault.get(h.shelf), n = h.writes
  for (const m of [undefined, 'weread.sync', undefined]) await h.session(m)
  A.equal(h.vault.get(h.shelf), before); A.equal(h.writes, n)
})
T('没变的书不再逐本取划线', async () => {
  const { w, h } = await synced(3); w.calls.length = 0; w.mark(w.books[1], 1, 5, '只有这本变了'); await h.session()
  A.deepEqual(w.calls.filter((c) => c.api === '/book/bookmarklist').map((c) => c.body.bookId), ['10002'])
})
T('R1 只追加:用户写在各处的字都在,新划线进对应章节', async () => {
  const { w, h } = await synced()
  h.edit(ID, (b) => b.replace('## 我的笔记\n', '## 我的笔记\n\n开头自己写的。\n').replace('> [!note|✍️] 先说道理,再说愿望。', '> [!note|✍️] 先说道理,再说愿望。\n\n章节里插的一段话。').replace('高处不胜寒', '高处不胜寒!!我改的') + '\n## 我加的一节\n\n尾巴。\n')
  const before = h.row(ID).body
  w.mark(w.books[0], 1, 99, '第一章的新划线'); w.mark(w.books[0], 3, 1, '第三章的新划线')
  await h.session()
  const after = h.row(ID).body
  A.ok(keeps(before, after), after)
  A.ok(after.indexOf('章节里插的一段话') < after.indexOf('第一章的新划线') && after.indexOf('第一章的新划线') < after.indexOf('### 第二章'))
  A.ok(after.indexOf('### 第二章') < after.indexOf('### 第三章') && after.indexOf('第三章的新划线') < after.indexOf('## 我加的一节'))
})
T('R1 微信读书里删掉的划线,书页里保留', async () => {
  const { w, h } = await synced(); w.books[0].marks.length = 0; w.books[0].sort += 9; const b = h.row(ID).body
  await h.session('weread.sync'); A.equal(h.row(ID).body, b)
})
T('R2 用户删掉的划线、整章、整本书都不加回来', async () => {
  const { w, h } = await synced()
  h.edit(ID, (b) => b.replace(/### 第一章[\s\S]*?(?=### 第二章)/, ''))
  const d = h.db(); d.rows = d.rows.filter((r) => r.id !== 'wr-10002'); h.vault.set(h.shelf, JSON.stringify(d))
  w.mark(w.books[0], 2, 500, '新的'); w.mark(w.books[1], 2, 500, '新的'); await h.session('weread.sync')
  const b = h.row(ID).body
  A.ok(!b.includes('高处不胜寒') && !b.includes('第一章') && b.includes('> [!quote|〰️] 新的')); A.equal(h.db().rows.length, 1)
})
T('同一章里文字相同的两条划线:都写进去;删掉一条后再来第三条也不多不少', async () => {
  const { w, h } = await synced(1); w.mark(w.books[0], 1, 300, '重复的话'); await h.session(); w.mark(w.books[0], 1, 400, '重复的话'); await h.session(); await h.session('weread.sync'); A.equal(count(h.row(ID).body, '重复的话'), 2)
  h.edit(ID, (b) => b.replace(/> \[!quote\|〰️\] 重复的话\n/, '')); await h.session('weread.sync'); A.equal(count(h.row(ID).body, '重复的话'), 1)
  w.mark(w.books[0], 1, 500, '重复的话'); await h.session(); await h.session('weread.sync'); A.equal(count(h.row(ID).body, '重复的话'), 2)
})
T('R2 接上书架时没列出的书后来又出现:用户删过的不加回来,之后新的照常追加', async () => {
  const { w, h } = await synced(2); const away = w.books.shift(); h.data.clear(); await h.session(); const p = h.boot(); await h.idle(); clickAsk(h, 0); await sleep(20); await h.idle(); p.stop()
  h.edit(ID, (b) => b.replace(/> \[!quote\|〰️\] 我欲[^\n]*\n\n/, '')); w.books.unshift(away); await h.session(); A.ok(!h.row(ID).body.includes('我欲乘风'))
  w.mark(away, 1, 700, '回来以后的'); await h.session(); A.equal(count(h.row(ID).body, '回来以后的'), 1); A.ok(!h.row(ID).body.includes('我欲乘风'))
})
T('翻页翻不动:书单报错不建半份;想法照写,这本下次再看', async () => {
  const w = makeWeread(1), h = makeHost(w), orig = w.request; let stuck = '/user/notebooks'
  w.request = async (u, i) => { if (i?.body) i = { ...i, body: JSON.stringify({ ...JSON.parse(i.body), lastSort: undefined }) }; const x = await orig(u, i); if (!i?.body?.includes(stuck)) return x; const d = x.json(); return { ...x, json: () => ({ ...d, hasMore: 1, synckey: 0 }) } }
  A.equal((await h.session()).code, 'reply'); A.equal(h.vault.size, 0); stuck = '/review/list/mine'; A.equal((await h.session()).phase, 'ok')
  w.request = orig; w.books[0].reviews.push({ review: { reviewId: 'late', type: 1, chapterUid: 1, range: '9-9', content: '漏下的想法' } }); await h.session(); A.equal(count(h.row(ID).body, '漏下的想法'), 1)
})
T('断开连接:正在跑的同步停下,不写书架', async () => {
  const w = makeWeread(3), h = makeHost(w); let g; w.hook = async (n) => { if (n === '/book/info' && !w.cut) { w.cut = true; h.page.mount({ update: (x) => { g = x.groups } }); await sleep(3); await g[0].items[1].buttons[0].onClick() } }
  const s = await h.session(); A.equal(s.phase, 'idle'); A.equal(h.vault.size, 0); A.equal(h.secrets.size, 0)
})
T('换了智库:上一个智库的待确认项不显示', async () => {
  const { h } = await synced(1); h.vault.delete(h.shelf); A.equal((await h.session()).phase, 'ask'); h.root = '/other'; h.secrets.clear(); h.ls.set('plugin.weread.tried', JSON.stringify({ at: Date.now(), vault: core.md5('/other').slice(0, 8) }))
  const p = h.boot(); let g; const un = h.page.mount({ update: (x) => { g = x.groups } }); await sleep(3); A.ok(!g.some((x) => x.id === 'ask')); un(); p.stop()
})
T('R2 同步途中删掉的书也不加回来', async () => {
  const { w, h } = await synced(); w.mark(w.books[0], 1, 99, '新划线')
  h.midWrite = (i) => { if (!i) { const d = h.db(); d.rows = d.rows.filter((r) => r.id !== ID); h.vault.set(h.shelf, JSON.stringify(d)) } }
  A.equal((await h.session()).phase, 'ok'); await h.session('weread.sync'); A.deepEqual(h.db().rows.map((r) => r.id), ['wr-10002'])
})
for (const [n, brk] of [['空文件', (h) => h.data.set('ledger.json', '')], ['半截 JSON', (h) => h.data.set('ledger.json', h.data.get('ledger.json').slice(0, 90))], ['结构不对', (h) => h.data.set('ledger.json', '{"v":1,"dbPath":"x","lang":"zh","books":{"1":{}}}')], ['读取报错', (h) => { h.readFails = () => true }]]) {
  T(`R2 清单${n}:停下来报错,一个字不写`, async () => {
    const { w, h } = await synced(); w.mark(w.books[0], 1, 1, '新的'); brk(h)
    const f = h.vault.get(h.shelf), l = h.data.get('ledger.json')
    const s = await h.session(); A.equal(s.code, 'ledger'); A.equal(h.vault.get(h.shelf), f); A.equal(h.data.get('ledger.json'), l); A.equal(h.notes.length, 1)
  })
}
T('R2 清单没了但书架还在:先问,不当成第一次;接上后只追加新的', async () => {
  const { w, h } = await synced()
  h.edit(ID, (b) => b.replace(/> \[!quote\|〰️\] 我欲[^\n]*\n\n/, ''))
  h.data.clear(); const f = h.vault.get(h.shelf)
  const s = await h.session(); A.equal(s.phase, 'ask'); A.deepEqual(s.ask, { kind: 'adopt', now: h.shelf }); A.equal(h.vault.get(h.shelf), f); A.equal(h.data.size, 0)
  const p = h.boot(); await h.idle(); clickAsk(h, 0); await sleep(20); const r = await h.idle(); p.stop()
  A.equal(r.note, 'adopted'); A.equal(r.n, 1); A.equal(h.vault.get(h.shelf), f)
  w.mark(w.books[0], 1, 999, '接上以后的'); w.books[0].progress = 77; await h.session()
  A.ok(h.row(ID).body.includes('接上以后的') && !h.row(ID).body.includes('我欲乘风')); A.equal(h.row(ID).cells.progress, 77)
})
T('R3 单元格:用户改过的跳过,没改的更新,清空的不填回,自己加的列不碰', async () => {
  const { w, h } = await synced()
  const d = h.db(); d.columns.push({ id: 'mine', name: '我的', type: 'text' }); d.columns.find((c) => c.id === 'time').name = '读了多久'; d.columns = d.columns.filter((c) => c.id !== 'url'); h.vault.set(h.shelf, JSON.stringify(d))
  h.cell(ID, 'status', '弃了'); h.cell(ID, 'mine', '保留'); h.cell(ID, 'author', undefined); h.cell(ID, 'rating', 5)
  Object.assign(w.books[0], { progress: 100, time: 7200, finish: 1726531200, rating: 800, author: '新作者' })
  for (let i = 0; i < 2; i++) await h.session('weread.sync')
  const c = h.row(ID).cells
  A.equal(c.status, '弃了'); A.equal(c.mine, '保留'); A.equal(c.author, undefined); A.equal(c.rating, 5)
  A.equal(c.progress, 100); A.equal(c.time, '2时'); A.equal(c.finished, core.day(1726531200)); A.equal(h.db().columns.find((x) => x.id === 'time').name, '读了多久'); A.ok(!h.db().columns.some((x) => x.id === 'url'))
})
T('R3 进度接口没给内容:原来的值留着', async () => {
  const { w, h } = await synced(1); const orig = w.request
  w.request = async (u, i) => (i?.body?.includes('getprogress') ? { status: 200, json: () => ({}) } : orig(u, i))
  await h.session('weread.sync'); A.equal(h.row(ID).cells.progress, 42); A.equal(h.row(ID).cells.time, '4时29分')
})
T('R3 接口没给某个字段:原来的值留着;明确说没有才清空', async () => {
  const w = makeWeread(1); w.books[0].finish = 1726531200; const h = makeHost(w); await h.session(); const orig = w.request
  w.books[0].rating = undefined; w.books[0].author = undefined; w.books[0].finish = 0; w.books[0].time = undefined
  await h.session('weread.sync'); const c = h.row(ID).cells; A.equal(c.rating, 9.3); A.equal(c.author, '测试作者'); A.equal(c.time, '4时29分'); A.equal(c.finished, undefined); A.ok(orig)
})
T('R3 接上已有书架时本来就空着的格子不填;用户清空的格子,值来回变也不填', async () => {
  const { w, h } = await synced(1); h.cell(ID, 'author', undefined); h.cell(ID, 'finished', undefined); h.data.clear()
  await h.session(); const p = h.boot(); await h.idle(); clickAsk(h, 0); await sleep(20); await h.idle(); p.stop(); w.books[0].author = '别人'; w.books[0].progress = 88
  await h.session('weread.sync'); A.equal(h.row(ID).cells.author, undefined); A.equal(h.row(ID).cells.progress, 88)
  h.cell(ID, 'time', undefined); w.books[0].time = 0; await h.session('weread.sync'); w.books[0].time = 9000; await h.session('weread.sync'); A.equal(h.row(ID).cells.time, undefined)
})
T('R2 新书刚写进去就被用户删掉:不再加回来;R3 刚写进去就被清空的格子不填', async () => {
  const { w, h } = await synced(1); for (const id of ['777', '888']) w.mark(w.addBook(id, '新书' + id), 1, 1, '一句')
  let k = 0; h.afterWrite = () => { if (k++) return; const d = h.db(); d.rows = d.rows.filter((r) => r.id !== 'wr-777'); delete d.rows.find((r) => r.id === 'wr-888').cells.author; h.vault.set(h.shelf, JSON.stringify(d)) }
  A.equal((await h.session()).phase, 'ok'); await h.session('weread.sync'); A.deepEqual(h.db().rows.map((r) => r.id), ['wr-888', ID]); A.equal(h.row('wr-888').cells.author, undefined)
})
T('列改过类型:旧行新行都不往里写', async () => {
  const { w, h } = await synced(1); const d = h.db(); d.columns.find((c) => c.id === 'time').type = 'number'; h.vault.set(h.shelf, JSON.stringify(d)); w.mark(w.addBook('777', '新书'), 1, 1, '一句'); await h.session()
  A.equal(h.row('wr-777').cells.time, undefined); A.equal(h.row('wr-777').cells.title, '新书')
})
T('R5 同一个位置换成了用户别的表:不往里加,先问', async () => {
  const { w, h } = await synced(1); const own = '{"version":2,"name":"x","columns":[{"id":"title","name":"t","type":"text"}],"rows":[{"id":"a","cells":{}}]}'; h.vault.set(h.shelf, own); w.mark(w.addBook('777', '新书'), 1, 1, '一句')
  A.equal((await h.session()).ask.kind, 'missing'); A.equal(h.vault.get(h.shelf), own)
})
T('R5 建书架那一刻冒出同名文件:不覆盖,清单退回,下次也不当成自己的', async () => {
  const w = makeWeread(1), h = makeHost(w); const other = JSON.stringify(core.newShelf([], 'zh')).replace('"rows":[]', '"rows":[{"id":"wr-1","cells":{}}]')
  h.crashAt = (x) => { if (x === 'create') h.vault.set(h.shelf, other); return false }
  A.equal((await h.session()).code, 'exists'); A.equal(h.data.size, 0); h.crashAt = null; A.equal((await h.session()).ask.kind, 'adopt'); A.equal(h.vault.get(h.shelf), other)
})
T('封面文件夹里已有同名文件:用它,不覆盖;用户清掉的封面不再下', async () => {
  const w = makeWeread(1), h = makeHost(w); h.vault.set('Plugins/weread/封面/10001.png', 'mine'); await h.session(); A.equal(h.vault.get('Plugins/weread/封面/10001.png'), 'mine'); A.equal(h.row(ID).cells.cover, '封面/10001.png')
  h.cell(ID, 'cover', undefined); await h.session('weread.sync'); A.equal(h.row(ID).cells.cover, undefined)
})
T('别的智库的窗口发来的请求不接', async () => {
  const { w, h } = await synced(1); const p = h.boot(); await h.idle(); w.calls.length = 0
  const send = async (vault) => { h.ls.set('plugin.weread.ask', JSON.stringify({ id: vault, kind: 'manual', vault })); p.win.dispatchEvent(Object.assign(new Event('storage'), { key: 'plugin.weread.ask', newValue: 'x' })); await sleep(10); await h.idle() }
  await send('ffffffff'); A.equal(w.calls.length, 0); await send(core.md5('/vault').slice(0, 8)); A.ok(w.calls.length > 0); p.stop()
})
T('R4 写到一半撞上别人的改动:重放,两边都在', async () => {
  const { w, h } = await synced(); w.mark(w.books[0], 1, 99, '新划线')
  h.midWrite = (i) => { if (i < 2) h.edit(ID, (b) => b.replace('## 我的笔记\n', `## 我的笔记\n\n别处写的${i}\n`)) }
  const s = await h.session(); A.equal(s.phase, 'ok'); const b = h.row(ID).body
  A.ok(b.includes('别处写的0') && b.includes('别处写的1')); A.equal(count(b, '新划线'), 1)
})
T('R4 一直冲突 / 宿主说文件坏了:不覆盖,报错,下次补上', async () => {
  const { w, h } = await synced(); w.mark(w.books[0], 1, 99, '新划线'); let k = 0
  h.midWrite = () => h.cell(ID, 'mine', ++k)
  A.equal((await h.session()).code, 'conflict'); A.ok(!h.vault.get(h.shelf).includes('新划线')); h.midWrite = null
  h.hostCorrupt = true; const f = h.vault.get(h.shelf); A.equal((await h.session()).code, 'corrupt'); A.equal(h.vault.get(h.shelf), f); h.hostCorrupt = false
  A.equal((await h.session()).phase, 'ok'); A.equal(count(h.row(ID).body, '新划线'), 1)
})
T('R4 书架文件是坏的 JSON:不动它', async () => { const { h } = await synced(); h.vault.set(h.shelf, '{"rows":'); A.equal((await h.session()).code, 'corrupt'); A.equal(h.vault.get(h.shelf), '{"rows":') })
T('R4 没有 mutateDb 的宿主:只能看,不发请求', async () => {
  const w = makeWeread(1), h = makeHost(w, { tweak: (c) => { delete c.app.mutateDb } }); const s = await h.session('weread.sync')
  A.equal(s.code, 'unsupported'); A.equal(w.calls.length, 0); A.equal(h.vault.size, 0)
})
T('R4 清单不会跑到书页前面:写完被旧正文盖掉就再写一次', async () => {
  const { w, h } = await synced(); const old = h.row(ID).body; w.mark(w.books[0], 1, 99, '新划线'); let n = 0
  h.afterWrite = () => { if (n++ === 0) h.edit(ID, () => old.replace('## 我的笔记\n', '## 我的笔记\n\n刚打的字\n')) }
  A.equal((await h.session()).phase, 'ok'); const b = h.row(ID).body; A.ok(b.includes('刚打的字')); A.equal(count(b, '新划线'), 1); A.equal(n, 2)
  h.afterWrite = () => h.edit(ID, () => old); w.mark(w.books[0], 1, 100, '又一条')
  A.equal((await h.session()).code, 'partial', '三次都没进去要说出来'); h.afterWrite = null; await h.session(); A.equal(count(h.row(ID).body, '又一条'), 1)
})
T('R5 书架被挪走:先问,不另建;选「用找到的」后接着追加', async () => {
  const { w, h } = await synced(); h.vault.set('读书/我的书.db', h.vault.get(h.shelf)); h.vault.delete(h.shelf); w.mark(w.books[0], 1, 99, '新划线')
  const s = await h.session(); A.deepEqual(s.ask, { kind: 'missing', was: h.shelf, now: '读书/我的书.db' }); A.ok(!h.vault.has(h.shelf)); A.equal(h.notes.length, 1)
  await h.session(); A.equal(h.notes.length, 1, '同一件事自动同步只提醒一次')
  const p = h.boot(); await h.idle(); clickAsk(h, 0); await sleep(20); await h.idle(); p.stop()
  A.equal(count(h.row(ID, '读书/我的书.db').body, '新划线'), 1); A.ok(!h.vault.has(h.shelf))
})
T('R5 书架被删掉:先问,点「重新建一份」才建', async () => {
  const { h } = await synced(); h.vault.delete(h.shelf)
  A.equal((await h.session()).ask.now, ''); A.ok(!h.vault.has(h.shelf))
  const p = h.boot(); await h.idle(); clickAsk(h, 0); await sleep(20); A.equal((await h.idle()).phase, 'ok'); p.stop(); A.equal(h.db().rows.length, 2)
})
T('R5 同名位置有用户自己的表:不覆盖', async () => { const w = makeWeread(1), h = makeHost(w); h.vault.set(h.shelf, '{"columns":[],"rows":[]}'); A.equal((await h.session()).code, 'exists'); A.equal(h.vault.get(h.shelf), '{"columns":[],"rows":[]}') })
for (const [n, brk, code] of [['断网', (w) => { w.offline = true }, 'offline'], ['服务器 500', (w) => { w.status = 500 }, 'busy'], ['单本出错', (w) => { w.errcode['/book/chapterinfo:10002'] = -1 }, 'api'], ['Key 失效', (w) => { w.errcode['/book/getprogress'] = -2012 }, 'auth']]) {
  T(`R6 第一次同步中途${n}:什么都不留,好了再来一次就成`, async () => {
    const w = makeWeread(3), h = makeHost(w); let k = 0
    w.hook = () => { if (++k === 5) brk(w) }
    const s = await h.session(); A.equal(s.code, code); A.equal(h.vault.size, 0); A.equal(h.data.size, 0); A.equal(h.notes.length, 1)
    Object.assign(w, { offline: false, status: 200, errcode: {}, hook: null }); A.equal((await h.session()).phase, 'ok'); A.equal(h.db().rows.length, 3)
  })
}
T('之后断网:书架不动,提示一条,好了补上', async () => {
  const { w, h } = await synced(); const f = h.vault.get(h.shelf); w.mark(w.books[0], 1, 99, '新划线'); w.offline = true
  await h.session(); await h.session(); A.equal(h.vault.get(h.shelf), f); A.equal(h.notes.length, 1); A.match(h.notes[0].m, /网络/)
  w.offline = false; await h.session(); A.equal(count(h.row(ID).body, '新划线'), 1)
})
T('之后一本出错:别的书照常,说清楚几本没成,下次补', async () => {
  const { w, h } = await synced(3); w.mark(w.books[0], 1, 99, '甲新'); w.mark(w.books[1], 1, 99, '乙新'); w.errcode['/book/bookmarklist:10001'] = -5
  const s = await h.session(); A.equal(s.code, 'partial'); A.equal(s.detail, '1'); A.ok(h.row('wr-10002').body.includes('乙新') && !h.row(ID).body.includes('甲新'))
  w.errcode = {}; await h.session(); A.equal(count(h.row(ID).body, '甲新'), 1)
})
T('Key 失效(HTTP 401 和错误码):说人话,不重试', async () => {
  const w = makeWeread(1); w.key = 'other'; const h = makeHost(w); A.equal((await h.session()).code, 'auth'); A.equal(w.calls.length, 1); A.match(h.notes[0].m, /API Key/)
})
T('没填 Key:自动不出声;钥匙串锁着 ≠ 没填', async () => {
  const w = makeWeread(1), h = makeHost(w); h.secrets.clear(); A.equal((await h.session()).code, 'no_key'); A.equal(h.notes.length, 0)
  h.locked = true; A.equal((await h.session()).code, 'secret'); A.equal(h.notes.length, 1); A.equal(w.calls.length, 0)
})
T('光标在书页里时不写;离开后写入,打的字和新划线都在', async () => {
  const { w, h } = await synced(); w.mark(w.books[0], 1, 99, '新划线')
  await h.session(undefined, async (p) => {
    p.doc.activeElement = { isContentEditable: true, closest: (s) => (s === '[role="dialog"]' ? {} : null) }; p.doc.dispatchEvent(new Event('focusin'))
    const n = h.writes
    for (let i = 0; i < 30; i++) { h.edit(ID, (b) => b.replace('## 我的笔记\n', `## 我的笔记\n字${i}\n`)); await sleep(5) }
    A.equal(h.writes, n, '编辑时不写'); A.equal(h.status().phase, 'waiting')
    p.doc.activeElement = null; p.doc.dispatchEvent(new Event('focusout')); await sleep(5)
  })
  const b = h.row(ID).body; A.equal(count(b, '新划线'), 1); for (let i = 0; i < 30; i++) A.ok(b.includes(`字${i}\n`))
})
T('两个窗口同时开着:只跑一次', async () => {
  const w = makeWeread(3), h = makeHost(w), a = h.boot(), b = h.boot(); await sleep(6); a.ctx.commands['weread.sync'].run(); b.ctx.commands['weread.sync'].run(); await sleep(8); await h.idle(); a.stop(); b.stop()
  A.equal(h.db().rows.length, 3); A.equal(count(h.row(ID).body, '高处不胜寒'), 1)
})
for (const [n, at, k] of [['建书架前', 'create', 1], ['建好书架、没记清单', 'data:ledger.json', 2]]) {
  T(`崩溃恢复:第一次停在${n}`, async () => {
    const w = makeWeread(2), h = makeHost(w); let i = 0; h.crashAt = (x) => x === at && ++i === k
    A.equal((await h.session()).phase, 'error'); h.crashAt = null; w.mark(w.books[0], 1, 99, '新划线')
    A.equal((await h.session()).phase, 'ok'); await h.session('weread.sync')
    A.equal(h.db().rows.length, 2); A.equal(count(h.row(ID).body, '高处不胜寒'), 1); A.equal(count(h.row(ID).body, '新划线'), 1)
  })
}
for (const [n, k] of [['写表前', 1], ['写表后、没记清单', 2]]) {
  T(`崩溃恢复:追加停在${n}`, async () => {
    const { w, h } = await synced(); w.mark(w.books[0], 1, 99, '新划线'); w.books[0].progress = 60; const nb = w.addBook('777', '新来的书'); w.mark(nb, 1, 1, '新书的划线')
    let i = 0; h.crashAt = (x) => x === 'data:ledger.json' && ++i === k
    A.equal((await h.session()).phase, 'error'); h.crashAt = null; w.books[0].progress = 80
    A.equal((await h.session()).phase, 'ok'); A.equal(h.db().rows.length, 3); A.equal(count(h.row(ID).body, '新划线'), 1); A.equal(h.row(ID).cells.progress, 80, '自己写的值没被当成用户改的')
    A.equal(count(h.row('wr-777').body, '新书的划线'), 1); A.equal(h.db().rows[0].id, 'wr-777', '新书在最前')
  })
}
T('同步途中换了智库 / 关了插件:不往别的库写', async () => {
  const { w, h } = await synced(); w.mark(w.books[0], 1, 99, '新划线'); const f = h.vault.get(h.shelf); w.hook = (n) => { if (n === '/book/bookmarklist') h.root = '/other' }
  A.equal((await h.session()).phase, 'idle'); A.equal(h.vault.get(h.shelf), f); A.equal(h.notes.length, 0)
})
T('封面域名没声明 / 取不到:照常同步,下次补上;用户换过的封面不动', async () => {
  const w = makeWeread(2), h = makeHost(w); w.coverError = 'net_domain_not_declared'; A.equal((await h.session()).phase, 'ok'); A.equal(h.row(ID).cells.cover, undefined)
  A.deepEqual(Object.keys(JSON.parse(h.appData.get('diagnostics.json')).covers), ['cdn.example.com']); h.cell('wr-10002', 'cover', '我的图.png'); w.coverError = ''
  await h.session(); A.equal(h.row(ID).cells.cover, '封面/10001.png'); A.equal(h.row('wr-10002').cells.cover, '我的图.png')
})
T('Key 和书里的内容不出现在清单、状态、诊断、提示里', async () => {
  const { h } = await synced(); await h.session('weread.sync')
  const rest = [...h.data.values(), ...h.appData.values(), ...h.ls.values(), JSON.stringify(h.notes)].join('\n')
  A.ok(h.w.calls.every((c) => (c.cover ? !c.auth : c.auth === 'Bearer SECRET-KEY-123')))
  A.ok(!rest.includes('SECRET-KEY')); A.ok(![...h.vault.values()].join('').includes('SECRET-KEY')); A.ok(!h.appData.get('diagnostics.json').match(/[一-龥]/), h.appData.get('diagnostics.json')); A.ok(!rest.includes('/vault'))
})
T('设置页:填 Key 先验再存;错的不存;断开只删 Key', async () => {
  const w = makeWeread(1); w.key = 'good'; const h = makeHost(w); h.secrets.clear(); const p = h.boot(); await h.idle(); let g; const un = h.page.mount({ update: (x) => { g = x.groups } }); await sleep(5)
  const input = () => g.find((x) => x.id === 'key').items[0]
  A.equal(input().inputType, 'password'); await input().button.onClick('bad'); A.equal(h.secrets.size, 0); A.match(input().desc, /不认/)
  await input().button.onClick(' good '); A.equal(h.secrets.get('api-key'), 'good'); await sleep(20); await h.idle(); A.equal(h.db().rows.length, 1); A.equal(input().value, undefined, '不回填')
  await g[0].items[1].buttons[0].onClick(); A.equal(h.secrets.size, 0); A.ok(h.vault.has(h.shelf)); un(); p.stop()
})
T('没有带划线的书:不建空书架', async () => { const w = makeWeread(0); w.addBook('9', '空书'); const h = makeHost(w); const s = await h.session(); A.equal(s.note, 'empty'); A.equal(h.vault.size, 0) })

// ── 纯函数 ──
T('正文插入:随机正文上只插不改', () => {
  const bits = ['## 我的笔记', '## 划线与想法', '### 第一章', '### 第二章', '#### 小节', '```', '自己写的一段', '', '> [!quote|〰️] 旧的', '> 引用', '- 列表', '  ', '## 别的']
  let seed = 7; const rnd = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
  const order = new Map([['第一章', 1], ['第二章', 2], ['第三章', 3]].map(([k, v]) => [core.norm(k), v]))
  for (let i = 0; i < 3000; i++) {
    const body = Array.from({ length: rnd(14) }, () => bits[rnd(bits.length)]).join('\n')
    const out = core.insertItems(body, [{ label: '第二章', order: 2, items: [{ kind: 'quote', text: '新增甲' }] }, { label: '第三章', order: 3, items: [{ kind: 'note', text: '新增乙' }] }], order, 'zh')
    let j = 0; for (const ch of out) if (ch === body[j]) j++
    A.equal(j, body.length, JSON.stringify([body, out])); A.equal(count(out, '新增甲'), 1); A.equal(count(out, '新增乙'), 1)
  }
})
T('同名章节、嵌套章节分得开', () => {
  const m = core.chapterMap([{ chapterUid: 1, chapterIdx: 1, level: 1, title: '上卷' }, { chapterUid: 2, chapterIdx: 2, level: 2, title: '序' }, { chapterUid: 3, chapterIdx: 3, level: 1, title: '下卷' }, { chapterUid: 4, chapterIdx: 4, level: 2, title: '序' }, { chapterUid: 5, chapterIdx: 5, level: 2, title: '序' }])
  A.deepEqual([...m.values()].map((c) => c.label), ['上卷', '上卷 · 序', '下卷', '下卷 · 序', '下卷 · 序 (2)'])
})
T('短划线被长划线包含时不会被当成已有', () => {
  const body = core.applyItems('## 划线与想法\n\n### 一\n\n> [!quote|〰️] 人生如逆旅\n', { items: [{ kind: 'quote', chapter: '1', text: '人生', ids: [] }], labels: { 1: '一' }, orders: { 1: 1 } }, 'zh'); A.ok(body.includes('] 人生\n'))
})
T('编辑器改写过转义后仍认得出;想法没有对应划线时带上原文', () => {
  const it = core.toItems([{ bookmarkId: 'a', chapterUid: 1, range: '1-2', markText: 'a*b* _x_ $5 &amp; [k](u)\n第二行' }], [{ review: { reviewId: 'r', type: 1, chapterUid: 1, range: '9-9', content: '想', abstract: '没划线的原句' } }, { review: { reviewId: 'q', type: 4, content: '总评' } }])
  A.deepEqual(it.map((i) => [i.kind, i.chapter, !!i.source]), [['note', 'review', false], ['quote', '1', false], ['note', '1', true]])
  const rewritten = `### 一\n\n${core.callout(it[1], 'zh').replace(/\\_x\\_/, '*x*').replace(/\\&amp;/, '&')}\n`; A.ok(core.presentKeys(rewritten).has(core.itemKey(it[1], '一', 'zh')))
})
T('manifest:域名、id、双语齐', () => {
  const m = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8')); A.match(m.id, /^[a-z0-9][a-z0-9-]*$/); A.deepEqual(m.network, ['i.weread.qq.com', 'cdn.weread.qq.com', 'res.weread.qq.com', 'wfqqreader-1252317822.image.myqcloud.com', 'weread-1258476243.file.myqcloud.com', 'wrco-40036.sh.gfp.tencent-cloud.com']); const sp = JSON.parse(readFileSync(new URL('./spaces/weread/space.json', import.meta.url), 'utf8')); A.equal(sp.layout.main[0].type, `plugin:${m.id}:shelf`); A.equal(sp.version, m.version); A.ok(m.nameEn && m.descriptionEn && m.onboarding.en)
  const X = new Function(`${SRC.slice(SRC.indexOf('const TEXT = {'), SRC.indexOf('const uiLang'))};return TEXT`)(); A.deepEqual(Object.keys(X.zh), Object.keys(X.en)); A.ok(!/console\.log|innerHTML/.test(SRC))
})

// ── 给 agent 用的查询脚本(skills/weread-shelf)──
const SHELF = fileURLToPath(new URL('./skills/weread-shelf/scripts/shelf.mjs', import.meta.url))
const ask = (...args) => new Promise((r) => execFile(process.execPath, [SHELF, ...args], { maxBuffer: 1e8 }, (e, stdout) => r({ code: e ? e.code : 0, size: stdout.length, ...JSON.parse(stdout) })))
/** 把同步出来的书架放进临时智库,工作文件夹和文件名都改过。 */
async function onDisk(prepare, fn, change = (d) => d) {
  const w = makeWeread(3); prepare?.(w); const h = makeHost(w); const s = await h.session(); A.equal(s.phase, 'ok', JSON.stringify(s))
  const dir = mkdtempSync(join(tmpdir(), 'weread-shelf-')), file = join(dir, '资料 库', 'My shelf.db')
  try { mkdirSync(join(dir, '资料 库')); writeFileSync(file, JSON.stringify(change(h.db()))); await fn({ v: ['--vault', dir], dir, file, h }) } finally { rmSync(dir, { recursive: true, force: true }) }
}
T('查询:改了名的书架也找得到;列书能按状态、进度、时长、日期筛,缺值的报出来', () => onDisk((w) => {
  Object.assign(w.books[0], { progress: 100, finish: 1726531200, time: 7200 }); Object.assign(w.books[1], { progress: 45, time: 1800 }); Object.assign(w.books[2], { progress: 100, time: 0 })
}, async ({ v, file }) => {
  const names = async (...a) => (await ask('books', ...v, ...a)).results.map((b) => b.title)
  const all = await ask('books', ...v); A.equal(all.shelf, file); A.equal(all.total, 3); A.equal(all.remaining, 0)
  const one = all.results.find((b) => b.id === ID); A.deepEqual([one.status, one.progressPercent, one.readingMinutes, one.finishedOn, one.highlights, one.thoughts], ['finished', 100, 120, '2024-09-17', 3, 1])
  A.deepEqual(await names('--status', 'finished', '--sort', 'finished'), ['测试书 1', '测试书 3']); A.deepEqual(await names('--status', '在读'), ['测试书 2']); A.deepEqual(await names('--min-progress', '10', '--max-progress', '90'), ['测试书 2'])
  const late = await ask('books', ...v, '--finished-since=2024-09-01'); A.deepEqual(late.results.map((b) => b.title), ['测试书 1']); A.deepEqual(late.leftOutBecauseUnknown, { finishedOn: 2 })
  const long = await ask('books', ...v, '--min-minutes', '60'); A.equal(long.total, 1); A.deepEqual(long.leftOutBecauseUnknown, { readingMinutes: 1 })
  A.deepEqual((await ask('books', ...v, '--min-minutes', '1', '--finished-since', '2020-01-01')).leftOutBecauseUnknown, { readingMinutes: 1, finishedOn: 2 })
  for (const a of [['--status', 'finised'], ['--min-progress', '1000']]) A.equal((await ask('books', ...v, ...a)).error, 'BAD_ARGUMENTS')
}))
T('查询:划线、想法、自己写的分得开,特殊字符还原,原文单列', () => onDisk((w) => {
  w.mark(w.books[0], 3, 700, '价格 $5 a*b_c [x] <b> 月亮'); w.think(w.books[0], 3, 800, '我想到月亮\n1. 第二行', '没划过线的原句')
}, async ({ v }) => {
  const r = await ask('search', '月亮', ...v); A.deepEqual(r.results.map((x) => [x.kind, x.book, x.chapter, x.text, x.passage]), [['highlight', '测试书 1', '第三章', '价格 $5 a*b_c [x] <b> 月亮', undefined], ['thought', '测试书 1', '第三章', '我想到月亮\n1. 第二行', '没划过线的原句']])
  A.deepEqual((await ask('search', '月亮', '--kind', 'thought', ...v)).results.map((x) => x.kind), ['thought']); A.equal((await ask('search', '自己写', ...v)).total, 0); A.deepEqual((await ask('search', '自己写', '--kind', 'note', ...v)).results.map((x) => [x.kind, x.chapter, x.text]), [['note', null, '### 读后感\n自己写的一段\n\n> [!note] 手写的引用']])
  A.equal((await ask('search', '月亮', '价格', '--all', ...v)).total, 1); A.equal((await ask('search', '月亮', '高处不胜寒', ...v)).total, 5)
  const none = await ask('search', '查无此句', ...v); A.deepEqual([none.ok, none.code, none.total], [true, 0, 0])
  const b = await ask('book', '测试书 1', ...v); A.deepEqual(b.results.map((x) => x.kind), ['note', 'highlight', 'highlight', 'thought', 'highlight', 'highlight', 'thought']); A.equal(b.book.id, ID)
  const many = await ask('book', '测试书', ...v); A.deepEqual([many.ok, many.error, many.books.length], [false, 'SEVERAL_BOOKS', 3]); A.equal((await ask('book', '没有的书', ...v)).error, 'BOOK_NOT_FOUND')
}, (d) => { const r = d.rows.find((x) => x.id === ID); r.body = r.body.replace('## 我的笔记\n', '## 我的笔记\n\n### 读后感\n自己写的一段\n\n> [!note] 手写的引用\n'); return d }))
T('查询:输出有上限,截断时说还剩多少,接着翻能取全;超长的一条分段不丢字', () => onDisk((w) => {
  for (let i = 0; i < 400; i++) w.mark(w.books[0], 1, 300 + i, `第${i}条 关键词 ${'字'.repeat(150)}`); w.think(w.books[1], 1, 900, '长'.repeat(9000) + '尾', '原'.repeat(5000) + '末')
}, async ({ v }) => {
  const seen = []; let r, off = 0
  do { r = await ask('book', ID, '--offset', String(off), ...v); A.ok(r.size < 40_000, String(r.size)); A.equal(r.offset + r.returned + r.remaining, r.total); A.equal(!!r.truncated, r.remaining > 0); seen.push(...r.results); off += r.returned } while (r.remaining)
  A.ok(seen.length > r.returned); A.equal(new Set(seen.filter((x) => x.text.includes('关键词')).map((x) => x.text)).size, 400)
  const s = await ask('search', '关键词', '--limit', '5', ...v); A.deepEqual([s.total, s.returned, s.remaining], [400, 5, 395]); A.match(s.truncated, /395 more.*--offset 5/); A.deepEqual(s.matchesPerBook, [{ book: '测试书 1', matches: 400 }])
  const parts = (await ask('book', 'wr-10002', '--kind', 'thought', ...v)).results.filter((x) => x.part); A.deepEqual(parts.map((x) => x.part), ['1/3', '2/3', '3/3']); A.equal(parts.map((x) => x.text).join(''), '长'.repeat(9000) + '尾')
  const src = (await ask('book', 'wr-10002', '--kind', 'thought', ...v)).results.filter((x) => x.passagePart); A.deepEqual(src.map((x) => x.passagePart), ['1/2', '2/2']); A.equal(src.map((x) => x.passage).join(''), '原'.repeat(5000) + '末')
  const cut = (await ask('search', '尾', ...v)).results[0]; A.equal(cut.excerptOf, 9001); A.equal(cut.passageExcerptOf, 5001); A.ok(cut.text.endsWith('尾') && cut.text.length < 1300)
}))
T('查询:找不到、读不出、坏文件各报各的,都不当成没有书', () => onDisk(null, async ({ v, dir, file }) => {
  const bad = async (error, ...a) => { const r = await ask(...a); A.deepEqual([r.ok, r.code, r.error], [false, 1, error], JSON.stringify(r)); A.ok(!('total' in r) && !('results' in r)); return r }
  await bad('VAULT_NOT_FOUND', 'books', '--vault', join(dir, '没有')); await bad('FILE_NOT_FOUND', 'books', '--file', join(dir, '没有.db'))
  const text = readFileSync(file, 'utf8')
  if (process.platform !== 'win32' && process.getuid() !== 0) { chmodSync(file, 0); await bad('FILE_UNREADABLE', 'search', '月', ...v); await bad('FILE_UNREADABLE', 'books', '--file', file); chmodSync(file, 0o644) }
  for (const t of [text.slice(0, text.length >> 1), '{"version":3,"columns":[{"id":"title"}],"rows":[', '', JSON.stringify({ rows: [{ id: 'wr-1' }] })]) { writeFileSync(file, t); await bad('FILE_CORRUPT', 'books', ...v); await bad('FILE_CORRUPT', 'books', '--file', file) }
  writeFileSync(file, JSON.stringify({ columns: [], rows: [] })); await bad('SHELF_NOT_FOUND', 'books', ...v); await bad('NOT_A_SHELF', 'books', '--file', file)
  { const d = JSON.parse(text); for (const r of d.rows) delete r.body; writeFileSync(file, JSON.stringify(d)); const r = await ask('search', '风', ...v); A.deepEqual([r.ok, r.total], [true, 0]); A.match(r.emptyPages, /^3 synced/) }
  writeFileSync(file, text); writeFileSync(join(dir, '坏的.db'), '{"rows":['); { const r = await ask('books', ...v); A.equal(r.total, 3); A.match(r.warning.message, /old copy/) } rmSync(join(dir, '坏的.db')); writeFileSync(join(dir, '别人的.db'), 'SQLite format 3\0'); A.equal((await ask('books', ...v)).warning, undefined)
  writeFileSync(join(dir, '另一份.db'), text); A.equal((await bad('SEVERAL_SHELVES', 'books', ...v)).files.length, 2)
  const d = JSON.parse(text); d.columns = d.columns.filter((c) => c.id !== 'progress'); writeFileSync(file, JSON.stringify(d)); await bad('COLUMN_MISSING', 'books', '--file', file, '--min-progress', '5')
  for (const a of [[], ['books'], ['books', ...v, '--min-progress', 'x'], ['search', ...v], ['books', ...v, '--nope', '1']]) A.deepEqual((({ ok, code, error }) => [ok, code, error])(await ask(...a)), [false, 2, 'BAD_ARGUMENTS'])
}))
T('查询:只读,不联网;技能说明写明不许改书架', () => onDisk(null, async ({ v, dir, file }) => {
  const before = readFileSync(file); for (const a of [['books'], ['search', '风'], ['book', ID]]) await ask(...a, ...v)
  A.ok(before.equals(readFileSync(file))); A.deepEqual(readdirSync(dir), ['资料 库']); A.deepEqual(readdirSync(join(dir, '资料 库')), ['My shelf.db'])
  A.deepEqual([...readFileSync(SHELF, 'utf8').matchAll(/from '([^']+)'/g)].map((m) => m[1]), ['node:fs', 'node:path']); A.match(readFileSync(SHELF, 'utf8'), /import \{ readFileSync, readdirSync, statSync \} from 'node:fs'/); A.ok(!/fetch\(|import\(|require\(/.test(readFileSync(SHELF, 'utf8')))
  const md = readFileSync(new URL('./skills/weread-shelf/SKILL.md', import.meta.url), 'utf8'); A.match(md, /^---\nname: weread-shelf\ndescription: .{100,1024}\n/); A.match(md, /Never change the bookshelf `\.db`/)
}))

function clickAsk(h, i) { let g; const un = h.page.mount({ update: (x) => { g = x.groups } }); g.find((x) => x.id === 'ask').items[0].buttons[i].onClick(); real(un) }
function real(f) { setTimeout(f, 50) }
// 每条用例各有自己的假宿主,互不相干,一起跑
await Promise.all(all.map(([n, f]) => test(n, f)))
console.log(`\n${ran - bad}/${ran}`)
process.exit(bad ? 1 : 0)
