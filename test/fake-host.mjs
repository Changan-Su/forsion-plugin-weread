// 假宿主:内存里的智库 + mutateDb 的比对交换、冲突重放、坏文件不进回调 + Web Locks。不检查 manifest 的 network。
import { readFileSync } from 'node:fs'
export const SRC = readFileSync(new URL('../main.js', import.meta.url), 'utf8')
export const makeWeread = new Function(`${readFileSync(new URL('./fake-gateway.js', import.meta.url), 'utf8')};return makeWeread`)()
export const core = new Function(`${SRC.split('/* @@HOST */')[0]};return core`)()
export const real = globalThis.setTimeout
export const sleep = (ms) => new Promise((r) => real(r, ms))
const SPEED = 200 // 插件里的等待按 1/200 走

export function makeLocks() {
  const held = [], pending = []
  const pump = () => {
    for (let i = 0; i < pending.length; i++) {
      const p = pending[i]
      const clash = [...held, ...pending.slice(0, i)].some((h) => h.name === p.name && !(h.mode === 'shared' && p.mode === 'shared'))
      if (clash) continue
      pending.splice(i--, 1); held.push(p)
      Promise.resolve().then(() => p.cb({ name: p.name, mode: p.mode })).then(p.ok, p.no).finally(() => { held.splice(held.indexOf(p), 1); pump() })
    }
  }
  return {
    request(name, opts, cb) {
      if (typeof opts === 'function') { cb = opts; opts = {} }
      const mode = opts.mode || 'exclusive'
      if (opts.ifAvailable && [...held, ...pending].some((h) => h.name === name && !(h.mode === 'shared' && mode === 'shared'))) return Promise.resolve(cb(null))
      return new Promise((ok, no) => {
        const p = { name, mode, cb, ok, no }
        pending.push(p)
        opts.signal?.addEventListener('abort', () => { const i = pending.indexOf(p); if (i >= 0) { pending.splice(i, 1); no(new DOMException('', 'AbortError')); pump() } })
        pump()
      })
    },
    query: async () => ({ held: held.map(({ name, mode }) => ({ name, mode })), pending: pending.map(({ name, mode }) => ({ name, mode })) }),
  }
}

/** 一台「电脑」:重开插件(boot)之间共用 vault / data / secrets。 */
export function makeHost(w, o = {}) {
  const h = {
    w, vault: new Map(), data: new Map(), appData: new Map(), secrets: new Map([['api-key', 'SECRET-KEY-123']]), root: '/vault', locale: 'zh', notes: [], writes: 0, opened: [], locks: makeLocks(), ls: new Map(), page: null,
    /** 真编辑器一改就整份覆盖 body */
    edit(rowId, fn, path = h.shelf) { const d = JSON.parse(h.vault.get(path)); const r = d.rows.find((x) => x.id === rowId); r.body = fn(r.body); h.vault.set(path, JSON.stringify(d)) },
    cell(rowId, id, v, path = h.shelf) { const d = JSON.parse(h.vault.get(path)); d.rows.find((x) => x.id === rowId).cells[id] = v; h.vault.set(path, JSON.stringify(d)) },
    db: (path = h.shelf) => JSON.parse(h.vault.get(path)), row: (id, path) => h.db(path).rows.find((r) => r.id === id), shelf: 'Plugins/weread/书架.db', ...o,
  }
  const layer = (m) => ({
    readText: async (p) => { if (h.readFails?.(p)) throw new Error('EIO'); return m.has(p) ? m.get(p) : null },
    remove: async (p) => void m.delete(p),
    write: async (p, d) => { if (h.crashAt?.(`data:${p}`)) throw new Error('CRASH'); m.set(p, d) },
  })
  h.boot = () => {
    let disposed = false
    const live = () => { if (disposed) throw new Error('plugin-disposed') }
    const doc = new EventTarget(), win = new EventTarget()
    doc.activeElement = null
    const ctx = {
      getLocale: () => h.locale, subscribeLocale: () => () => {}, notify: (m, x) => h.notes.push({ m, ...x }), commands: {},
      registerCommand: (c) => { ctx.commands[c.id] = c }, registerSettingsPage: (p) => { h.page = p }, registerView: (v) => { h.view = v },
      ui: { mountEmptyState: (el, o) => { el.empty = o; return { dispose() { el.empty = null } } } },
      net: { request: (...a) => { live(); return w.request(...a) } },
      secrets: { get: async (k) => { if (h.locked) throw Object.assign(new Error('x'), { code: 'secrets_locked' }); return h.secrets.get(k) ?? null }, set: async (k, v) => void h.secrets.set(k, v), delete: async (k) => void h.secrets.delete(k), has: async (k) => h.secrets.has(k) },
      storage: { ...layer(h.appData), vault: () => (h.root ? layer(h.data) : null) },
      app: {
        vaultRoot: () => h.root, vaultKind: 'local', workFolder: () => 'Plugins/weread', openFile: (p) => h.opened.push(p), openSettings: (x) => h.opened.push(`settings:${x}`),
        listFiles: async () => [...h.vault.keys()], readFile: async (p) => (h.vault.has(p) ? h.vault.get(p) : null),
        readBytes: async (p) => h.vault.get(p) ?? null,
        writeBytes: async (p, b) => { live(); h.vault.set(p, b) },
        writeFileScoped: async (p, text, root, { create } = {}) => { live(); if (root !== h.root) throw new Error('stale'); if (h.crashAt?.('create')) throw new Error('CRASH'); if (create && h.vault.has(p)) return false; h.vault.set(p, text); h.writes++; return true },
        mutateDb: async (p, fn) => {
          for (let i = 0; i <= 3; i++) {
            if (!h.vault.has(p)) return { ok: false, error: 'file missing' }
            const text = h.vault.get(p)
            let d; try { d = JSON.parse(text) } catch { return { ok: false, corrupt: true } }
            if (h.hostCorrupt) return { ok: false, corrupt: true }
            const before = structuredClone(d), next = fn(d)
            if (JSON.stringify(fn(before)) !== JSON.stringify(next)) throw new Error('mutateDb 回调不是纯函数')
            if (!next) return { ok: true }
            h.midWrite?.(i)
            if (h.vault.get(p) !== text) continue
            h.vault.set(p, JSON.stringify(next)); h.writes++
            h.afterWrite?.()
            return { ok: true }
          }
          return { ok: false, conflict: true }
        },
      },
    }
    h.tweak?.(ctx)
    const localStorage = { getItem: (k) => h.ls.get(k) ?? null, setItem: (k, v) => void h.ls.set(k, String(v)), removeItem: (k) => void h.ls.delete(k) }
    const st = (fn, ms) => { const x = real(fn, Math.min(ms, 40_000) / SPEED); x.unref?.(); return x }
    const dispose = new Function('ctx', 'setTimeout', 'localStorage', 'navigator', 'document', 'window', SRC)(ctx, st, localStorage, { locks: h.locks }, doc, win)
    return { ctx, doc, win, stop: () => { disposed = true; dispose() } }
  }
  h.status = () => JSON.parse(h.ls.get('plugin.weread.status') || '{}')
  /** 等到不再跑。 */
  h.idle = async (ms = 8000) => {
    const end = Date.now() + ms
    for (let calm = 0; calm < 4;) {
      if (Date.now() > end) throw new Error('等同步结束超时: ' + JSON.stringify(h.status()))
      await sleep(4)
      const q = await h.locks.query()
      calm = q.held.some((l) => l.name.endsWith('run')) ? 0 : calm + 1
    }
    return h.status()
  }
  /** 开一次 Forsion:自动同步一次,然后关掉。 */
  h.session = async (mode, during) => {
    h.ls.delete('plugin.weread.tried')
    const p = h.boot()
    await sleep(6)
    if (during) await during(p)
    const s = await h.idle()
    let out = s
    if (mode) { p.ctx.commands[mode].run(); await sleep(8); out = await h.idle() }
    p.stop()
    return out
  }
  return h
}
