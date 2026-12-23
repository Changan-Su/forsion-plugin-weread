/**
 * 真界面台架:隔离的 Forsion(临时 home + 临时智库)里装上真的 main.js,网络换成假网关,别的都是真的
 * (系统加密存储、设置窗口、数据库、书页编辑器、落盘)。
 *   GENESIS_DESKTOP=<已构建的 desktop 检出> node test/ui.cjs [main|size]
 * 截图和收据写进 .raw/。要占 GUI 锁,在 Forsion 仓里用 .claude/skills/forsion-demo/scripts/locked-run.cjs 跑。
 */
const fs = require('fs'), path = require('path')
const REPO = path.join(__dirname, '..')
const { open } = require(path.join(REPO, '../../.claude/skills/forsion-demo/scripts/shoot-lib.cjs'))
const MODE = process.argv[2] || 'main'
const SIZE = MODE === 'size'
const BOOKS = SIZE ? 56 : 6, PER = SIZE ? 100 : 0
let vault, home, failed = 0
const check = (n, ok, d = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d === '' ? '' : '  | ' + d}`) }
// 每个窗口各有一份假网关,后加的划线经 localStorage 传,几个窗口看到的一样
const PRELUDE = `
${fs.readFileSync(path.join(__dirname, 'fake-gateway.js'), 'utf8')}
const w = makeWeread(${BOOKS}); w.key = 'TEST-KEY'
const LONG = '春江潮水连海平,海上明月共潮生。滟滟随波千万里,何处春江无月明。江流宛转绕芳甸,月照花林皆似霰。空里流霜不觉飞,汀上白沙看不见。'
for (const b of w.books) for (let i = 0; i < ${PER}; i++) { if (i % 5 === 4) w.think(b, 1 + i % 3, 200 + i, '想法' + i + ',' + LONG.slice(0, 40)); else w.mark(b, 1 + i % 3, 200 + i, i + LONG) }
w.books.forEach((b, i) => { b.progress = i % 3 ? 20 + i : 100; b.finish = i % 3 ? 0 : 1726531200; b.time = 900 * (i + 1) })
const colors = ['#c9a27e', '#7e9cc9', '#8fb58a', '#b98ab5', '#c98a8a', '#8ab5b3']
w.cover = (url) => { const i = Number(/(\\d+)\\.jpg/.exec(url)[1]), c = document.createElement('canvas'); c.width = 240; c.height = 340; const g = c.getContext('2d'); g.fillStyle = colors[i % 6]; g.fillRect(0, 0, 240, 340); g.fillStyle = 'white'; g.font = '36px sans-serif'; g.fillText('测试书', 30, 80); return Uint8Array.from(atob(c.toDataURL('image/png').split(',')[1]), (x) => x.charCodeAt(0)) }
const seen = new Set()
const shared = async (url, init) => { for (const [i, m] of JSON.parse(localStorage.getItem('fake.extra') || '[]').entries()) if (!seen.has(i)) { seen.add(i); w.mark(w.book(m.book), m.ch, m.pos, m.text) } ; return w.request(url, init) }
const T = (window.__weread = { real: ctx, w, commands: {} })
ctx = Object.create(ctx, { net: { value: { request: shared } }, registerCommand: { value: (c) => { T.commands[c.id] = c; return T.real.registerCommand(c) } } })
`
const seed = (x) => {
  vault = x.vault; home = x.home
  const d = path.join(home, 'plugins/weread'); fs.mkdirSync(d, { recursive: true })
  fs.copyFileSync(path.join(REPO, 'manifest.json'), path.join(d, 'manifest.json'))
  for (const f of ['icon.png', 'icon.svg']) if (fs.existsSync(path.join(REPO, f))) fs.copyFileSync(path.join(REPO, f), path.join(d, f))
  fs.cpSync(path.join(REPO, 'spaces'), path.join(d, 'spaces'), { recursive: true })
  fs.writeFileSync(path.join(d, 'main.js'), PRELUDE + fs.readFileSync(path.join(REPO, 'main.js'), 'utf8'))
}
const file = () => path.join(vault, 'Plugins/weread/书架.db')
const row = (id = 'wr-10001') => JSON.parse(fs.readFileSync(file(), 'utf8')).rows.find((r) => r.id === id)
const until = async (f, ms = 15000) => { const end = Date.now() + ms; for (;;) { try { const v = await f(); if (v) return v } catch { /* 还没好 */ } if (Date.now() > end) return false; await new Promise((r) => setTimeout(r, 100)) } }

;(async () => {
  const s = await open({ dir: REPO, tag: `weread-${MODE}`, space: 'amadeus', beforeLaunch: seed, settle: 900 })
  const { win, app } = s
  win.setDefaultTimeout(8000)
  const st = () => s.ev(() => JSON.parse(localStorage.getItem('plugin.weread.status') || '{}'))
  const add = (book, ch, text) => s.ev((m) => { const l = JSON.parse(localStorage.getItem('fake.extra') || '[]'); l.push({ pos: 900 + l.length, ...m }); localStorage.setItem('fake.extra', JSON.stringify(l)) }, { book, ch, text })
  const settings = async () => {
    await s.ev(() => window.__weread.real.app.openSettings('plugin-settings')) // 书页弹层会拦快捷键
    const sp = await until(async () => { for (const p of app.windows()) if (p !== win && await p.locator('.settings-main').count().catch(() => 0)) return p }, 15000)
    if (!sp) throw new Error('设置窗口没开出来')
    sp.setDefaultTimeout(8000)
    await sp.locator('.settings-nav').getByText('微信读书', { exact: true }).first().click()
    await sp.waitForSelector('input[type="password"]'); return sp
  }
  const openBook = async (name) => { await win.locator('.amx-db-card', { hasText: name }).first().click(); await win.waitForSelector('.amx-db-peek-body [contenteditable="true"]'); await s.sleep(900) }
  const goSpace = (name) => win.locator(`button[aria-label="${name}"]`).first().click()
  const closeBook = () => win.locator('.amx-db-peek button').first().click()
  try {
    await until(() => st().then((x) => x.code), 8000) // 智库恢复后才会自动同步一次
    check('没填 Key 时不建书架、不弹提示', !fs.existsSync(file()) && (await st()).code === 'no_key', JSON.stringify(await st()))
    if (!SIZE) { await goSpace('微信读书'); check('Space 没连接时说明缺什么', await until(() => win.getByText('还没有连接微信读书').count(), 8000)); await s.sleep(700); await s.shot('space-empty'); await win.getByRole('button', { name: '去连接' }).click() }
    let sp = await settings()
    console.log('NOTE  设置窗口里有没有智库', await sp.evaluate(() => !!window.__weread.real.app.vaultRoot()), '锁互通', await sp.evaluate(async () => !!navigator.locks))
    await sp.screenshot({ path: path.join(REPO, '.raw/settings-empty.png') })
    if (!SIZE) { await sp.evaluate(() => { window.open = (u) => { window.__opened = u } }); await sp.getByRole('button', { name: '去申请' }).click(); check('「去申请」打开微信读书的页面', await sp.evaluate(() => window.__opened) === 'https://weread.qq.com/r/weread-skills') }
    if (!SIZE) { await sp.locator('input[type="password"]').fill('WRONG'); await sp.getByRole('button', { name: '连接', exact: true }).last().click(); check('错的 Key 说人话', await until(() => sp.getByText('不认这把 API Key').count(), 5000)); await sp.screenshot({ path: path.join(REPO, '.raw/settings-bad.png') }) }
    await sp.locator('input[type="password"]').fill('TEST-KEY'); const t0 = Date.now()
    await sp.getByRole('button', { name: '连接', exact: true }).last().click()
    await until(() => sp.evaluate(() => { const x = JSON.parse(localStorage.getItem('plugin.weread.status') || '{}'); return x.phase === 'running' }), 5000)
    if (!SIZE) { await sp.close(); console.log('NOTE  点完连接就关掉了设置窗口') }
    check('书架建出来了', await until(() => fs.existsSync(file()) && st().then((x) => x.phase === 'ok'), 60000), `${Date.now() - t0}ms ${JSON.stringify(await st())}`)
    check('Key 不在任何文件里', !require('child_process').spawnSync('grep', ['-rl', 'TEST-KEY', path.join(home, 'plugin-data'), path.join(home, 'plugins-data'), vault], { encoding: 'utf8' }).stdout.trim())
    if (SIZE) { await sp.screenshot({ path: path.join(REPO, '.raw/settings-done.png') }); await sp.close() }
    const bytes = fs.statSync(file()).size, marks = JSON.parse(fs.readFileSync(file(), 'utf8')).rows.reduce((n, r) => n + r.body.split('[!').length - 1, 0)
    console.log(`NOTE  书架 ${(bytes / 1024).toFixed(0)} KB,${BOOKS} 本 ${marks} 条,平均每条 ${(bytes / marks).toFixed(0)} 字节`)
    if (!SIZE) { check('同步完 Space 自己换成书架', await until(() => win.locator('.amx-db-gallery img').count(), 10000)); await s.sleep(900); await s.shot('space-shelf'); await s.ev(() => window.__weread.real.app.vaultRoot()) }
    const t1 = Date.now()
    await s.ev(() => window.__weread.commands['weread.open'].run()); await win.waitForSelector('.amx-db-gallery img', { timeout: 20000 })
    console.log(`NOTE  打开书架到看见封面 ${Date.now() - t1}ms(含 700ms 的窗口应答等待)`)
    await s.sleep(900); await s.shot(`${MODE}-gallery`)
    const t2 = Date.now(); await win.locator('.amx-db-card', { hasText: '测试书 1' }).last().click(); await win.waitForSelector('.amx-db-peek-body [contenteditable="true"] blockquote, .amx-db-peek-body .callout, .amx-db-peek-body [data-callout]', { timeout: 20000 }).catch(() => {}); console.log(`NOTE  点开一本书 ${Date.now() - t2}ms`)
    await s.sleep(900); await s.shot(`${MODE}-book`)
    if (SIZE) {
      // 打字手感:每敲一下到画面更新
      await win.locator('.amx-db-peek-body h2').first().click(); await win.keyboard.press('End'); await win.keyboard.press('Enter')
      const lag = []; for (let i = 0; i < 20; i++) { const a = Date.now(); await win.keyboard.type('x'); await s.ev(() => new Promise((r) => requestAnimationFrame(() => r()))); lag.push(Date.now() - a) }
      lag.sort((a, b) => a - b); console.log(`NOTE  打字每键 中位 ${lag[10]}ms 最慢 ${lag[19]}ms`)
      await closeBook(); await s.sleep(900)
      await add('10001', 1, '新增的一条'); const t3 = Date.now(); await s.ev(() => window.__weread.commands['weread.sync'].run()); check('大书架再次同步', await until(() => row().body.includes('新增的一条'), 60000), `${Date.now() - t3}ms`)
      return
    }
    // ── 开着书页打字时触发同步(从命令、从设置窗口各一次)
    const note = async () => { await win.locator('.amx-db-peek-body h2').first().click(); await win.keyboard.press('End'); await win.keyboard.press('Enter') }
    await closeBook(); await s.sleep(500); await openBook('测试书 1'); await note()
    await add('10001', 1, '打字时来的第一条'); await add('10001', 3, '打字时来的第三章')
    const words = 'the quick brown fox jumps over the lazy dog again and again'
    const typing = win.keyboard.type(words, { delay: 90 }); await s.sleep(500); await s.ev(() => window.__weread.commands['weread.sync'].run()); await typing
    await until(() => st().then((x) => x.phase === 'waiting'), 6000)
    check('光标在书页里时先不写', (await st()).phase === 'waiting' && !row().body.includes('打字时来的'), JSON.stringify(await st()))
    await win.keyboard.type(' tail'); await s.shot('typing'); await closeBook()
    check('离开书页后写进去了', await until(() => st().then((x) => x.phase === 'ok'), 12000), JSON.stringify(await st()))
    await s.sleep(1200)
    let b = row().body; check('打的字一字不差', b.includes(words + ' tail')); check('新划线都在,各一条', b.split('打字时来的第一条').length === 2 && b.split('打字时来的第三章').length === 2)
    await openBook('测试书 1'); await s.shot('after-typing'); await note(); await win.keyboard.type('second '); await add('10001', 2, '从设置窗口来的')
    sp = await settings(); await sp.getByRole('button', { name: '立即同步' }).click()
    check('设置窗口点同步,也等主窗口的书页', await until(() => sp.getByText('等你离开书页后写入').count(), 8000) && !row().body.includes('从设置窗口来的')); await sp.screenshot({ path: path.join(REPO, '.raw/settings-waiting.png') }); await sp.close()
    await win.keyboard.type('more'); await closeBook(); check('离开后也写进去了', await until(() => row().body.includes('从设置窗口来的') && row().body.includes('second more'), 12000))
    // ── 特殊字符按原样显示
    const ODD = ['价格是 $5 和 $6,a*b*c 与 _x_ 和 [链](http://a.b)', '<b>粗</b> `码` ~~删~~ \\ &amp; ![图](x.png) [[双链]]', '1. 第一段\n2. 第二段\n# 第三段\n- 第四段']
    await until(() => st().then((x) => x.phase === 'ok')); for (const t of ODD) await add('10002', 1, t); await s.ev(() => window.__weread.commands['weread.sync'].run()); await until(() => row('wr-10002').body.includes('第四段'))
    await s.sleep(1500); await openBook('测试书 2'); const shown = await s.ev(() => document.querySelector('.amx-db-peek-body').innerText)
    for (const t of ODD) for (const l of t.split('\n')) check(`原样显示:${l.slice(0, 24)}`, shown.includes(l))
    await s.shot('odd'); await note(); await win.keyboard.type('touch'); await s.sleep(900); await closeBook(); await s.sleep(600)
    const n0 = row('wr-10002').body; await s.ev(() => window.__weread.commands['weread.sync'].run()); await s.sleep(1200); await until(() => st().then((x) => x.phase === 'ok')); check('编辑器重写过格式后再同步,不重复', row('wr-10002').body === n0)
    await win.getByText('表格', { exact: true }).first().click().catch(() => {}); await s.sleep(700); await s.shot('table')
    // ── 改名、挪走之后先问
    fs.renameSync(file(), path.join(vault, '挪走的书架.db')); await s.sleep(1500); await s.ev(() => window.__weread.commands['weread.sync'].run()); check('书架挪走后先问', await until(() => st().then((x) => x.phase === 'ask'), 12000) && !fs.existsSync(file()), JSON.stringify((await st()).ask))
    await s.sleep(600); await s.shot('toast'); sp = await settings(); await s.sleep(500); await sp.screenshot({ path: path.join(REPO, '.raw/settings-ask.png') }); await sp.getByRole('button', { name: '用找到的这份' }).click(); check('接上找到的那份', await until(() => st().then((x) => x.phase === 'ok'), 12000) && !fs.existsSync(file()))
  } catch (e) { failed++; console.log('FAIL', String(e).slice(0, 700)); await s.shot('fail').catch(() => {}) } finally {
    check('页面没有报错', !s.errors.length, s.errors.slice(0, 2).join(' '))
    await s.done(); console.log(failed ? `${failed} 项没过` : '全过'); process.exit(failed ? 1 : 0)
  }
})()
