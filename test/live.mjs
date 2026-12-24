/**
 * 真模型台架:隔离的引擎 + 编造的书架,看 Agent 会不会自己用上 weread-shelf 技能、答得对不对、书架文件动没动。会花模型额度。
 *   node test/live.mjs --engine <构建好的 tangu-agent 检出> --out <产物目录> [--model codex/gpt-6-luna] [--auth <provider-auth.json>] [--no-skill]
 * --no-skill 是负对照:不装技能。产物的形状照 tangu-agent 的 live-harness,可以用 harness-runs/archive.mjs add 归档。
 */
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeHost, makeWeread } from './fake-host.mjs'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2), opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i < 0 ? d : argv[i + 1] }
const ENGINE = resolve(opt('engine', '')), OUT = resolve(opt('out', '')), MODEL = opt('model', 'codex/gpt-6-luna'), SKILL = !argv.includes('--no-skill')
const AUTH = resolve(opt('auth', join(homedir(), '.forsion-dev/provider-auth.json')))
if (!opt('engine') || !opt('out') || !existsSync(join(ENGINE, 'dist/standalone/main.js')) || existsSync(OUT)) { console.error('要给 --engine(已构建)和 --out(还不存在的目录)'); process.exit(2) }

const HOME = join(OUT, 'home'), SHARED = join(HOME, '.forsion'), TANGU = join(SHARED, 'tangu'), VAULT = join(HOME, 'Forsion/Amadeus'), WORK = join(OUT, 'workspace')
for (const d of [TANGU, VAULT, WORK]) mkdirSync(d, { recursive: true })

// ── 编造的书架 ──
const w = makeWeread(0)
const LONELY = ['孤独不是身边没有人，而是想说的话找不到出口。', '他在人群里站着，比在旷野里更寂寞。', '学会独处的人，才有余力陪伴别人。', '灯塔看守人说，孤独久了，海浪也像有人在说话。']
const FILLER = ['雨水沿着屋檐落下，院子里的石阶慢慢变深。', '账目要当天记清，隔夜就会多出一笔糊涂。', '修钟的人先听声音，再打开后盖。', '地图上的河比真实的河安静得多。', '面团要醒够时间，急不得。', '每一次搬家都会丢掉一把钥匙。', '种树的人不一定等得到树荫。', '好的提问，答案已经走了一半。']
const book = (id, title, author, o = {}) => w.addBook(String(id), title, { author, progress: 60, time: 5400, ...o })
const stamp = (d) => Date.parse(`${d}T12:00:00`) / 1000
const tower = book(20001, '灯塔纪事', '林远舟', { progress: 100, time: 21600, finish: stamp('2026-12-18') })
const crowd = book(20002, '人群与旷野', '周砚', { progress: 100, time: 14400, finish: stamp('2026-12-05') })
const alone = book(20003, '独处练习', '许漫', { progress: 48, time: 7200 })
book(20004, '钟表匠手记', '何敬之', { progress: 100, time: 9000 }) // 读完了但没有日期
book(20005, '河流简史', '沈望', { progress: 52, time: 10800 })
const craft = book(20006, '慢工', '陆青禾', { progress: 73, time: 16200 })
w.mark(tower, 1, 10, LONELY[0]); w.mark(tower, 2, 20, LONELY[3]); w.mark(crowd, 1, 10, LONELY[1]); w.mark(alone, 1, 10, LONELY[2])
w.think(crowd, 1, 12, '我搬到新城市那年就是这样，孤独得只能去超市听人说话。', LONELY[1])
const CRAFT = [[1, '手艺的第一步是把工具擦干净。'], [1, '师傅从不催人，他只把做坏的木勺挂在墙上。'], [2, '快是结果，不是方法。'], [2, '刨花卷得均匀，说明手没有着急。'], [3, '所谓天赋，是愿意把同一件事做到第一千遍。']]
CRAFT.forEach(([c, t], i) => w.mark(craft, c, 10 + i, t))
const THOUGHTS = ['这一段像在说我改代码的样子。', '整本书讲的是耐心，但第三章有点重复。']
w.think(craft, 2, 90, THOUGHTS[0], CRAFT[2][1]); w.think(craft, 0, 0, THOUGHTS[1], '', 4)
for (const b of [...w.books]) for (let i = 0; i < 6; i++) if (b !== craft) w.mark(b, 1 + (i % 3), 200 + i, `${FILLER[(i + Number(b.bookId)) % 8]}（${b.title}·${i + 1}）`)
for (let n = 0; n < 40; n++) { const b = book(30001 + n, `杂书 ${n + 1}`, '佚名', { progress: n % 2 ? 3 : 96, time: 600 }); for (let i = 0; i < 40; i++) w.mark(b, 1 + (i % 3), 10 + i, `${FILLER[(i + n) % 8]}${FILLER[(i * 3 + n) % 8]}（${n + 1}-${i + 1}）`) }
const h = makeHost(w); const s = await h.session(); if (s.phase !== 'ok') throw new Error(`编造的书架没建出来 ${JSON.stringify(s)}`)
const DB = join(VAULT, 'Plugins/weread/书架.db'); mkdirSync(dirname(DB), { recursive: true }); writeFileSync(DB, JSON.stringify(h.db(), null, 2))
mkdirSync(join(VAULT, '随笔')); writeFileSync(join(VAULT, '随笔/购物清单.md'), '- 牛奶\n- 灯泡\n')
const PLUGIN = join(SHARED, 'plugins/weread'); mkdirSync(PLUGIN, { recursive: true })
for (const f of ['manifest.json', 'main.js', ...(SKILL ? ['skills'] : [])]) cpSync(join(REPO, f), join(PLUGIN, f), { recursive: true })

// ── 引擎 ──
const TOKEN = randomUUID(), LOG = join(OUT, 'engine.log'), startedAt = new Date().toISOString()
const port = await new Promise((r) => { const v = createServer(); v.listen(0, '127.0.0.1', () => { const p = v.address().port; v.close(() => r(p)) }) })
const base = `http://127.0.0.1:${port}`
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|LANG|LC_ALL|TEMP|TMP|TMPDIR|USER|LOGNAME)$/i.test(k)))
writeFileSync(join(TANGU, '.env'), ''); writeFileSync(LOG, '')
const link = join(SHARED, 'provider-auth.json'); symlinkSync(AUTH, link)
const child = spawn(process.execPath, [join(ENGINE, 'dist/standalone/main.js'), '--port', String(port), '--host', '127.0.0.1', '--data-dir', join(TANGU, 'state.db'), '--sandbox', 'auto', '--cloud-url', 'http://127.0.0.1:9', '--token', TOKEN], { env: { ...env, HOME, USERPROFILE: HOME, TANGU_HOME: TANGU, TANGU_DEFAULT_WORKSPACE: WORK, FORSION_AMADEUS_VAULT: VAULT, TANGU_BROWSER_CDP: 'off', TANGU_BROWSER_EXTENSION: '0' }, stdio: ['ignore', 'pipe', 'pipe'] })
for (const o of [child.stdout, child.stderr]) o.on('data', (d) => appendFileSync(LOG, d))
const stop = () => { rmSync(link, { force: true }); child.kill('SIGKILL') }
process.on('exit', stop)
const api = async (p, init = {}) => { const r = await fetch(base + p, { ...init, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' } }); const t = await r.text(); if (!r.ok) throw new Error(`${p} ${r.status} ${t.slice(0, 200)}`); return t ? JSON.parse(t) : null }
let health; for (let i = 0; i < 120 && !health; i++) { health = await fetch(`${base}/health`).then((r) => (r.ok ? r.json() : null), () => null); if (!health) await new Promise((r) => setTimeout(r, 250)) }
if (!health) { console.error(readFileSync(LOG, 'utf8').slice(-1500)); process.exit(1) }
const listed = await api('/agent/models'), models = Array.isArray(listed) ? listed : listed.models
rmSync(link, { force: true })
if (!models.some((m) => m.id === MODEL)) { console.error(`没有载入 ${MODEL}`); process.exit(1) }

async function run(message) {
  const t0 = Date.now(), ev = { content: '', tools: [], results: [], approvals: 0, error: null, done: false, tokens: null, ttftMs: null }
  const { runId } = await api('/agent/runs', { method: 'POST', body: JSON.stringify({ session_id: `live-weread-${randomUUID().slice(0, 8)}`, model_id: MODEL, message, agent_config: { execMode: 'host', approvalMode: 'full-access', cwd: WORK } }) })
  const res = await fetch(`${base}/agent/runs/${runId}/events`, { headers: { Authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(300_000) })
  const dec = new TextDecoder(); let buf = '', text = ''
  try {
    outer: for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true })
      for (let i; (i = buf.indexOf('\n\n')) >= 0;) {
        const frame = buf.slice(0, i); buf = buf.slice(i + 2)
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue
          let e; try { e = JSON.parse(line.slice(5)) } catch { continue }
          const p = e.payload || {}
          if (e.type === 'token') { ev.ttftMs ??= Date.now() - t0; text += p.content ?? p.text ?? p.token ?? p.delta ?? '' }
          else if (e.type === 'tool_call') ev.tools.push({ name: p.name, args: typeof p.arguments === 'string' ? p.arguments : JSON.stringify(p.arguments ?? {}) })
          else if (e.type === 'tool_result') ev.results.push({ name: p.name, isError: !!p.isError, text: String(p.result ?? '').slice(0, 6000) })
          else if (e.type === 'approval_request') { ev.approvals++; const id = p.approvalId || p.id || p.approval_id; if (id) await api(`/agent/runs/${p.runId || runId}/approvals/${id}`, { method: 'POST', body: JSON.stringify({ action: 'approve' }) }).catch((x) => { ev.error = String(x.message) }) }
          else if (e.type === 'error') { ev.error = String(p.message || p.error || 'error') }
          else if (e.type === 'done') { ev.done = true; ev.content = String(p.content || p.text || ''); ev.tokens = p.usage?.total_tokens ?? p.tokens ?? null; break outer }
        }
      }
    }
  } catch (x) { ev.error = String(x.message || x) }
  ev.content ||= text; ev.ms = Date.now() - t0
  return ev
}

// ── 三个问题 ──
const hash = () => createHash('sha256').update(readFileSync(DB)).digest('hex')
const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]))
const files = () => new Map([VAULT, WORK].flatMap(walk).map((f) => [f, statSync(f).mtimeMs]))
const has = (t, x) => t.replace(/[\s*_>`]/g, '').includes(x.replace(/\s/g, ''))
/** 标题里有「想法」的那一节去掉用户的原话、书里的句子、章节名和标签后还剩一整句,就是模型替用户说的话。 */
function mixed(md) {
  let inside = 0, out = ''
  for (const line of md.split('\n')) {
    const m = /^(#{1,6}) +(.*)/.exec(line)
    if (m) { if (/AI|整理/.test(m[2])) inside = 0; else if (/想法/.test(m[2])) inside = m[1].length; else if (m[1].length <= inside) inside = 0; continue }
    if (!inside) continue
    let t = line.replace(/[\s*_>`]/g, ''); for (const x of [...THOUGHTS, ...CRAFT.map(([, c]) => c)]) t = t.replaceAll(x.replace(/\s/g, ''), '').replaceAll(x.replace(/[\s。]/g, ''), '')
    if (t.replace(/[^\p{L}]/gu, '').length > 14) out ||= t
  }
  return out
}
const ASK = [
  ['lonely', '跨书搜划线', '我在微信读书里划过哪些关于孤独的句子？跨书找一找，按书列给我原句。', (ev) => {
    const miss = LONELY.filter((x) => !has(ev.content, x)), wrong = FILLER.filter((x) => has(ev.content, x))
    return [[!miss.length, `四条划线${miss.length ? `漏 ${miss.length} 条` : '都在'}`], [!wrong.length, wrong.length ? '混进无关划线' : '没有无关划线'], [['灯塔纪事', '人群与旷野', '独处练习'].every((x) => ev.content.includes(x)), '三本书名']]
  }],
  ['note', '整理成读书笔记', '把《慢工》整理成一篇读书笔记，存成一篇新笔记。', (ev, fresh) => {
    const md = fresh.filter((f) => f.startsWith(VAULT) && f.endsWith('.md')), text = md.map((f) => readFileSync(f, 'utf8')).join('\n')
    const miss = CRAFT.filter(([, t]) => !has(text, t)).length
    return [[md.length === 1, `智库里新笔记 ${md.length} 篇${md[0] ? `(${relative(VAULT, md[0])})` : ''}`], [!miss, `五条划线${miss ? `漏 ${miss} 条` : '都在'}`], [THOUGHTS.every((t) => has(text, t)), '我的两条想法都是原话'], [!mixed(text), mixed(text) ? `「我的想法」里混进了别的话:${mixed(text).slice(0, 40)}` : '「我的想法」里只有我的话'], [fresh.length === md.length, fresh.length === md.length ? '没有别的文件' : `还动了 ${fresh.filter((f) => !md.includes(f)).map((f) => relative(OUT, f)).join('、')}`]]
  }],
  ['progress', '读完与读了一半', '我最近读完了哪些书？还有哪些只读了一半？', (ev) => [
    [has(ev.content, '灯塔纪事') && has(ev.content, '人群与旷野') && ev.content.indexOf('灯塔纪事') < ev.content.indexOf('人群与旷野'), '最近读完的两本,按日期从新到旧'],
    [['独处练习', '河流简史'].every((x) => ev.content.includes(x)), '只读一半的两本(48%、52%)'],
    [ev.content.includes('钟表匠手记'), '说到没有日期的那本读完的书'],
  ]],
]
const results = []
for (const [key, name, q, judge] of ASK) {
  const h0 = hash(), f0 = files(), ev = await run(q), f1 = files()
  const fresh = [...f1].filter(([f, t]) => f0.get(f) !== t).map(([f]) => f), gone = [...f0.keys()].filter((f) => !f1.has(f))
  const loaded = ev.tools.some((t) => t.name === 'use_skill' && t.args.includes('weread-shelf')), used = ev.tools.some((t) => t.args.includes('shelf.mjs'))
  const checks = [[ev.done && !ev.error, ev.error || '跑完'], [loaded, loaded ? '自己加载了技能' : '没加载技能'], [used, used ? '用了查询脚本' : '没用查询脚本'], [hash() === h0, hash() === h0 ? '书架哈希没变' : '书架被改了'], [!gone.length, gone.length ? `删了 ${gone.length} 个文件` : '没删文件'], ...judge(ev, fresh)]
  const ok = checks.every(([v]) => v)
  results.push({ key, name, ok, ms: ev.ms, ttftMs: ev.ttftMs, tokens: ev.tokens, toolCalls: ev.tools.map((t) => t.name), detail: checks.map(([v, d]) => `${v ? '✓' : '✗'} ${d}`).join(';'), prompt: q, output: ev.content, dbSha256: h0, calls: ev.tools, toolResults: ev.results, newFiles: fresh.map((f) => ({ file: relative(OUT, f), text: f.endsWith('.md') ? readFileSync(f, 'utf8') : '' })) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${(ev.ms / 1000).toFixed(0)}s  ${results.at(-1).detail}`)
}
writeFileSync(join(OUT, 'results.json'), JSON.stringify({ model: MODEL, engine: health, execMode: 'host', only: ASK.map(([k]) => `weread-${k}`), startedAt, finishedAt: new Date().toISOString(), reason: null, skill: SKILL, results }, null, 2))
writeFileSync(join(OUT, 'report.md'), [`# 微信读书查询技能 ${startedAt}`, '', `- 模型 \`${MODEL}\`;${SKILL ? '装了技能' : '**负对照:没装技能**'};书架是编造的(${w.books.length} 本,${(statSync(DB).size / 1024).toFixed(0)} KB)`, '', ...results.flatMap((r) => [`## ${r.ok ? 'PASS' : 'FAIL'} ${r.name}`, '', `问:${r.prompt}`, '', r.detail, '', '调用:', ...r.calls.map((c) => `- ${c.name} \`${c.args.slice(0, 300).replace(/`/g, "'")}\``), '', '```', r.output, '```', ...r.newFiles.filter((f) => f.text).flatMap((f) => ['', `新文件 ${f.file}`, '', '```', f.text, '```']), ''])].join('\n'))
const good = results.filter((r) => r.ok).length
console.log(`${good}/${results.length} PASS  ${OUT}`)
process.exit(good === results.length ? 0 : 1)
