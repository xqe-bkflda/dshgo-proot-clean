// 环境清理（proot）：
//   1) 面板：快速扫描，只列出几个大目录（/root/.cache、/root/.npm、/root/.gradle、/tmp 等）及其文件数、
//      推荐清理度、扫描进度条；只清理用户勾选的大目录内容。
//   2) 工具 proot_clean：AI 可扫描/清理这些大目录，也可扫描/删除 /root/workspace 内的垃圾目录。
//   3) 删除闸门：只在 AI 经本插件扫描出垃圾候选后生效，拦截与扫描结果相关的删除命令，强制走插件；
//      未扫描过、或与扫描结果无关的删除命令一律放行，不干预。
// 扫描/删除都在独立 worker 线程里跑（每个大目录一个 worker 并行），不阻塞 DSH 主线程。

import fs from 'node:fs'
import { createRequire } from 'node:module'
import { Worker } from 'node:worker_threads'

export const name = 'local-proot-clean'
export const inject = ['tools']

const REQUIRE_ANCHOR = '/opt/dsh/node_modules/@deepseek-ai/dsh-tools/package.json'
const DSH_TOOLS_PATH = '/opt/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js'
const WORKSPACE = '/root/workspace'
const ITEMS = [
  { key: 'cache', path: '/root/.cache', label: '.cache', desc: '通用缓存（pip、浏览器等），可再生', rank: '推荐清理' },
  { key: 'npm', path: '/root/.npm', label: '.npm', desc: 'npm 下载缓存，可再生', rank: '推荐清理' },
  { key: 'g1', path: '/root/.gradle/caches/build-cache-1', label: '.gradle/caches/build-cache-1', desc: 'Gradle 本地构建缓存，删后需重新编译', rank: '可清' },
  { key: 'g2', path: '/root/.gradle/wrapper/dists', label: '.gradle/wrapper/dists', desc: 'Gradle wrapper 发行包，删后需重新下载', rank: '可清' },
  { key: 'g3', path: '/root/.gradle/caches/modules-2', label: '.gradle/caches/modules-2', desc: 'Gradle 依赖缓存，删后需重新下载', rank: '可清' },
  { key: 'g4', path: '/root/.gradle', exclude: ['/root/.gradle/caches/build-cache-1', '/root/.gradle/wrapper/dists', '/root/.gradle/caches/modules-2'], label: '.gradle 其余', desc: '除上述三项外的其余 Gradle 文件', rank: '可清' },
  { key: 'trash', path: '/root/.local/share/Trash', label: '回收站', desc: '已删除文件暂存处', rank: '推荐清理' },
  { key: 'tmp', path: '/tmp', label: '/tmp', desc: '临时文件，可能含运行中会话文件', rank: '谨慎' },
]
const ITEM_BY_KEY = new Map(ITEMS.map((it) => [it.key, it]))
const SCAN_ROOTS = ITEMS.map((it) => it.path)
const SCAN_TIMEOUT_MS = 30000

// ---------------------------------------------------------------- 大目录推荐度
function recommendFor(p) {
  if (p === '/tmp') return { level: 'warn', tag: '谨慎', reason: '含运行中会话/临时文件，删前确认' }
  if (p.startsWith('/root/.gradle')) return { level: 'warn', tag: '可清', reason: 'Gradle 缓存，重下会慢' }
  if (p === '/root/.npm') return { level: 'good', tag: '推荐', reason: 'npm 下载缓存，可再生' }
  if (p === '/root/.cache') return { level: 'good', tag: '推荐', reason: '通用缓存，可再生' }
  if (p === '/root/.local/share/Trash') return { level: 'good', tag: '推荐', reason: '回收站' }
  return { level: 'warn', tag: '可清', reason: '缓存目录' }
}

// ---------------------------------------------------------------- 删除闸门（AI 扫描后才生效）
const DELETE_PATTERNS = [
  /Remove-Item(?![A-Za-z-])/i,
  /(?<![A-Za-z-])RemoveDirectory/,
  /(?<![A-Za-z-])DeleteFile/,
  /(?<![A-Za-z-])DeleteDirectory/,
  /(?<![A-Za-z-])MoveToRecycleBin/,
  /(?<![A-Za-z-])SendToRecycleBin/,
  /(?<![A-Za-z-])MoveFileToRecycleBin/,
  /::Delete(?![a-zA-Z-])/,
  /Clear-RecycleBin/i,
  /git\s+clean\b/i,
  /(?<![a-z0-9_])rm(?![a-z0-9_])/i,
  /(?<![a-z0-9_])rmdir(?![a-z0-9_])/i,
  /(?<![a-z0-9_])del(?![a-z0-9_])/i,
  /(?<![a-z0-9_])rd(?![a-z0-9_])/i,
  /(?<![a-z0-9_])erase(?![a-z0-9_])/i,
  /\brmdirSync?\b/i,
  /\brmSync\b/i,
  /\bunlinkSync?\b/i,
  /\brmtree\b/i,
  /\bos\.remove\b/i,
  /\bos\.unlink\b/i,
  /\bfs\.rm\b/i,
  /\bfs\.rmSync\b/i,
  /\bfs\.unlinkSync\b/i,
  /\bshutil\.rmtree\b/i,
  /\.unlink\s*\(/i,
  /\s-delete\b/i,
]
const GATED_TOOLS = new Set(['pwsh', 'bash', 'sh', 'run_code'])

function commandText(exec) {
  const args = exec.arguments
  if (args && typeof args.command === 'string') return args.command
  if (args && typeof args.code === 'string') return args.code
  return ''
}

function findDeleteLines(exec) {
  if (!GATED_TOOLS.has(exec.name)) return []
  const text = commandText(exec)
  if (!text) return []
  const matched = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (DELETE_PATTERNS.some((p) => p.test(line))) {
      matched.push(line.length > 160 ? line.slice(0, 159) + '…' : line)
    }
  }
  return matched
}

// 命令是否和本次扫描结果相关：匹配完整路径，或工作区扫描项的相对路径
function isRelatedToScan(text, state) {
  if (!text) return false
  if (text.includes(WORKSPACE)) return true
  for (const p of state.allowlist.keys()) {
    if (text.includes(p)) return true
  }
  for (const p of state.workspaceAllowlist.keys()) {
    if (text.includes(p)) return true
    const rel = p.startsWith(WORKSPACE + '/') ? p.slice(WORKSPACE.length + 1) : ''
    if (rel.length >= 3 && text.includes(rel)) return true
  }
  return false
}

function buildReason(exec, matched) {
  const shown = matched.slice(0, 8).map((line) => `  • ${line}`).join('\n')
  const tail = matched.length > 8 ? `\n  …（另有 ${matched.length - 8} 条删除命令）` : ''
  return `这条删除命中了 AI 通过 proot_clean 扫描出的垃圾目录，请改用插件删除，不要用 shell 的 rm -rf。\n${shown}${tail}\n工作区：action=workspace_scan 列目录 → action=workspace_delete 删 paths；大目录：action=scan → action=delete（清空选中目录）。与本次扫描无关的删除不受影响。`
}

function applyDeleteGate(ctx, state) {
  // 只有本会话调用过 proot_clean 扫描、且命令与扫描结果相关时才拦截；未扫描过或无关删除一律放行。
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!state.armed) return next()
    const matched = findDeleteLines(exec)
    if (matched.length === 0) return next()
    if (!isRelatedToScan(commandText(exec), state)) return next()
    return { kind: 'deny', reason: buildReason(exec, matched) }
  }, { prepend: true })
}

// ---------------------------------------------------------------- worker 脚本
const COUNT_WORKER_SRC = `
import { parentPort, workerData } from 'node:worker_threads'
import fs from 'node:fs'
import path from 'node:path'
const root = workerData.root
const excludes = new Set(workerData.excludes || [])
const deadline = Date.now() + workerData.timeoutMs
let files = 0
let dirs = 0
let lastPost = Date.now()
const stack = [root]
let timedOut = false
try {
  while (stack.length) {
    if (Date.now() > deadline) { timedOut = true; break }
    const d = stack.pop()
    let entries
    try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      const fp = path.join(d, e.name)
      if (excludes.has(fp)) continue
      if (e.isDirectory()) { dirs++; stack.push(fp) }
      else if (!e.isSymbolicLink()) files++
    }
    if (Date.now() - lastPost > 300) {
      lastPost = Date.now()
      parentPort.postMessage({ tick: true, files, dirs })
    }
  }
  parentPort.postMessage({ done: true, timedOut, files, dirs })
} catch (err) {
  parentPort.postMessage({ done: true, timedOut, files, dirs, error: String((err && err.message) || err) })
}
`

const DELETE_ROOT_WORKER_SRC = `
import { parentPort, workerData } from 'node:worker_threads'
import fs from 'node:fs'
import path from 'node:path'
const root = workerData.root
const excludes = new Set(workerData.excludes || [])
const removed = []
const failed = []
try {
  if (root === '/' || !root.startsWith('/')) throw new Error('bad root')
  const entries = fs.readdirSync(root)
  for (const name of entries) {
    const fp = path.join(root, name)
    if (excludes.has(fp)) continue
    try { fs.rmSync(fp, { recursive: true, force: true }); removed.push(name) }
    catch (e) { failed.push({ name, error: String((e && e.message) || e) }) }
  }
  parentPort.postMessage({ ok: true, removed: removed.length, removedNames: removed.slice(0, 50), failed: failed.slice(0, 20) })
} catch (err) {
  parentPort.postMessage({ ok: false, error: String((err && err.message) || err), removed: removed.length })
}
`

const WORKSPACE_WORKER_SRC = `
import { parentPort, workerData } from 'node:worker_threads'
import fs from 'node:fs'
import path from 'node:path'
const WORKSPACE = ${JSON.stringify(WORKSPACE)}
const GARBAGE_DIR_RE = /^(?:__pycache__|\\.pytest_cache|\\.mypy_cache|\\.ruff_cache|node_modules|\\.turbo|\\.parcel-cache|\\.next|\\.vite|\\.cache|\\.gradle|dist|build|target|out|coverage|\\.nyc_output|\\.venv|venv|\\.tox|\\.eggs|.*\\.egg-info|tmp|temp|\\.tmp)$/
const deadline = Date.now() + workerData.timeoutMs
const items = []
let timedOut = false
function walk(dir, depth) {
  if (Date.now() > deadline) { timedOut = true; return }
  if (depth > 5) return
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    if (Date.now() > deadline) { timedOut = true; return }
    const fp = path.join(dir, e.name)
    let st
    try { st = fs.lstatSync(fp) } catch { continue }
    if (st.isSymbolicLink()) continue
    if (e.isDirectory()) {
      if (GARBAGE_DIR_RE.test(e.name)) {
        let files = 0, bytes = 0
        const st2 = [fp]
        while (st2.length) {
          if (Date.now() > deadline) { timedOut = true; break }
          const d = st2.pop()
          let ee; try { ee = fs.readdirSync(d, { withFileTypes: true }) } catch { continue }
          for (const x of ee) {
            const f2 = path.join(d, x.name)
            try { if (x.isDirectory()) st2.push(f2); else if (x.isFile()) { files++; bytes += fs.lstatSync(f2).size } } catch {}
          }
        }
        items.push({ path: fp, kind: 'workspace-garbage-dir', fileCount: files, sizeBytes: bytes, modified: st.mtime ? st.mtime.toISOString() : null })
      } else if (!e.name.startsWith('.')) walk(fp, depth + 1)
    }
  }
}
if (workerData.mode === 'workspace_scan') {
  if (fs.existsSync(WORKSPACE)) walk(WORKSPACE, 0)
  parentPort.postMessage({ done: true, ok: true, action: 'workspace_scan', timedOut, items })
} else {
  const paths = workerData.paths || []
  const results = []
  for (const p of paths) {
    const abs = path.resolve(p)
    if (!abs.startsWith(WORKSPACE + '/')) { results.push({ path: abs, ok: false, reason: '仅允许删除 ' + WORKSPACE + ' 内的路径' }); continue }
    try { fs.rmSync(abs, { recursive: true, force: true }); results.push({ path: abs, ok: true }) }
    catch (e) { results.push({ path: abs, ok: false, reason: String((e && e.message) || e) }) }
  }
  parentPort.postMessage({ done: true, ok: true, action: 'workspace_delete', results, deleted: results.filter((r) => r.ok).length })
}
`

function runWorker(source, payload, timeoutMs) {
  return new Promise((resolve) => {
    const worker = new Worker(source, { eval: true, workerData: payload })
    let settled = false
    const finish = (v) => {
      if (settled) return
      settled = true
      clearTimeout(killTimer)
      worker.terminate().catch(() => {})
      resolve(v)
    }
    const killTimer = setTimeout(() => {
      finish({ ok: false, error: '超时，worker 已强制结束', timedOut: true })
    }, timeoutMs + 5000)
    worker.on('message', (msg) => { if (msg && msg.done) finish(msg) })
    worker.on('error', (err) => finish({ ok: false, error: String(err.message || err), timedOut: false }))
    worker.on('exit', (code) => { if (!settled) finish({ ok: false, error: `worker 退出 code=${code}`, timedOut: false }) })
  })
}

// 扫描一个大目录，带 tick 回调；返回 {files, dirs, timedOut, error}
function countRoot(root, timeoutMs, onTick, excludes = []) {
  return new Promise((resolve) => {
    const worker = new Worker(COUNT_WORKER_SRC, { eval: true, workerData: { root, timeoutMs, excludes } })
    let settled = false
    let last = { files: 0, dirs: 0 }
    const finish = (v) => {
      if (settled) return
      settled = true
      clearTimeout(killTimer)
      worker.terminate().catch(() => {})
      resolve(v)
    }
    const killTimer = setTimeout(() => {
      finish({ files: last.files, dirs: last.dirs, timedOut: true, error: '扫描超时' })
    }, timeoutMs + 5000)
    worker.on('message', (msg) => {
      if (msg.tick) { last = { files: msg.files, dirs: msg.dirs }; onTick && onTick(msg.files, msg.dirs) }
      else if (msg.done) finish({ files: msg.files, dirs: msg.dirs, timedOut: msg.timedOut, error: msg.error })
    })
    worker.on('error', (err) => finish({ files: last.files, dirs: last.dirs, error: String(err.message || err) }))
    worker.on('exit', (code) => { if (!settled) finish({ files: last.files, dirs: last.dirs, error: `worker 退出 code=${code}` }) })
  })
}

// 清空一个大目录的内容（保留目录本身）
function deleteRootContents(root, excludes = []) {
  return new Promise((resolve) => {
    const worker = new Worker(DELETE_ROOT_WORKER_SRC, { eval: true, workerData: { root, excludes } })
    let settled = false
    const finish = (v) => {
      if (settled) return
      settled = true
      clearTimeout(killTimer)
      worker.terminate().catch(() => {})
      resolve(v)
    }
    const killTimer = setTimeout(() => finish({ ok: false, error: '删除超时', removed: 0 }), 65000)
    worker.on('message', (msg) => finish(msg))
    worker.on('error', (err) => finish({ ok: false, error: String(err.message || err), removed: 0 }))
    worker.on('exit', (code) => { if (!settled) finish({ ok: false, error: `worker 退出 code=${code}`, removed: 0 }) })
  })
}

function textOf(value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

function getDefineTool() {
  try {
    const req = createRequire(REQUIRE_ANCHOR)
    return req(DSH_TOOLS_PATH).defineTool
  } catch { return null }
}

export function apply(ctx) {
  const state = {
    armed: false,
    allowlist: new Map(),
    workspaceAllowlist: new Map(),
  }
  applyDeleteGate(ctx, state)

  const ui = {
    busy: false,
    progress: 0,
    progressText: '未扫描',
    status: '就绪',
    message: '',
    selected: [],
    roots: [],
    scanSeq: 0,
  }

  const SHORT = {
    cache: '.cache',
    npm: '.npm',
    g1: 'build-cache-1',
    g2: 'wrapper/dists',
    g3: 'modules-2',
    g4: '.gradle 其余',
    trash: '回收站',
    tmp: '/tmp',
  }

  const rootFor = (p) => ui.roots.find((r) => r.path === p)
  const itemKeyForPath = (p) => (ITEMS.find((it) => it.path === p) || {}).key

  const dirExists = (p) => { try { return fs.statSync(p).isDirectory() } catch { return false } }

  const buildLabels = () => {
    const labels = {}
    for (const it of ITEMS) {
      const r = rootFor(it.path)
      const sel = ui.selected.includes(it.path)
      const mark = sel ? '✓ ' : '○ '
      let tail = '未扫描'
      if (!dirExists(it.path)) tail = '无此目录'
      else if (r) {
        if (!r.done) tail = '扫描中'
        else tail = `${r.timedOut ? '≥' : ''}${r.files || 0} 个文件`
      }
      labels[it.key] = `${mark}${SHORT[it.key] || it.path} · ${tail}`
    }
    return labels
  }

  const buildSubs = () => {
    const subs = {}
    for (const it of ITEMS) subs[it.key] = `${it.desc} · ${it.rank}`
    return subs
  }

  const findItem = (key) => ITEM_BY_KEY.get(String(key || ''))
  const isMissing = (it) => !dirExists(it.path)

  const emitPanel = () => {
    if (!emitPanel.fn) return
    emitPanel.fn({
      status: ui.busy ? '扫描中…' : '就绪',
      progress: ui.progress,
      progressText: ui.progressText,
      summary: ui.roots.length
        ? `${ui.roots.length} 项 · ${ui.roots.reduce((a, b) => a + (b.files || 0), 0)} 文件`
        : '',
      message: ui.message,
      labels: buildLabels(),
      subs: buildSubs(),
      selected: ui.selected,
      selectedCount: ui.selected.length,
      armed: state.armed,
    })
  }
  emitPanel.fn = null

  const existingItems = () => ITEMS.filter((it) => { try { return fs.statSync(it.path).isDirectory() } catch { return false } })

  const scanRoots = async (timeoutMs = SCAN_TIMEOUT_MS, onProgress) => {
    const items = existingItems()
    const results = items.map((it) => ({
      path: it.path,
      key: it.key,
      excludes: it.exclude || [],
      files: 0,
      dirs: 0,
      done: false,
      timedOut: false,
      recommend: recommendFor(it.path),
    }))
    let doneCount = 0
    const notify = () => onProgress && onProgress(doneCount, results.length, results)
    const tasks = results.map((item) => {
      return countRoot(item.path, timeoutMs, (files, dirs) => {
        item.files = files
        item.dirs = dirs
        notify()
      }, item.excludes).then((res) => {
        item.files = res.files || 0
        item.dirs = res.dirs || 0
        item.timedOut = !!res.timedOut
        if (res.error) item.error = res.error
        item.done = true
        doneCount++
        notify()
      })
    })
    await Promise.all(tasks)
    return results
  }

  const doScan = async () => {
    if (ui.busy) return { ok: false, error: '正在扫描中' }
    ui.busy = true
    ui.progress = 0
    ui.progressText = '0 / 0'
    ui.message = '正在并行统计各项文件数…'
    state.allowlist.clear()
    state.armed = false
    const items = existingItems()
    ui.roots = items.map((it) => ({
      path: it.path,
      key: it.key,
      excludes: it.exclude || [],
      files: 0,
      dirs: 0,
      done: false,
      timedOut: false,
      recommend: recommendFor(it.path),
    }))
    ui.selected = []
    emitPanel()
    const seq = ++ui.scanSeq
    const results = await scanRoots(SCAN_TIMEOUT_MS, (done, total, current) => {
      if (seq !== ui.scanSeq) return
      ui.progress = total ? Math.round((done / total) * 100) : 0
      ui.progressText = `${done} / ${total}`
      if (current) ui.roots = current
      emitPanel()
    })
    if (seq !== ui.scanSeq) return { ok: false, error: '扫描被新一次扫描取代' }
    ui.roots = results
    for (const r of results) {
      if (r.files > 0) state.allowlist.set(r.path, true)
    }
    if (state.allowlist.size > 0) state.armed = true
    ui.busy = false
    ui.progress = 100
    ui.progressText = `${results.length} / ${results.length}`
    const totalFiles = results.reduce((a, b) => a + (b.files || 0), 0)
    ui.message = results.length
      ? `扫描完成：${results.length} 项、${totalFiles} 个文件。点列表项选中要清理的内容，再点「删除全部」`
      : '没有发现可清理的项'
    emitPanel()
    return { ok: true, action: 'scan', roots: results, totalFiles }
  }

  const toggleSelect = (key) => {
    const it = findItem(key)
    if (!it) return { toast: '未知选项' }
    if (isMissing(it)) return { toast: '无此目录' }
    if (!state.allowlist.has(it.path)) return { toast: '还没扫到这一项，先点「快速扫描」等它扫完' }
    ui.selected = ui.selected.includes(it.path)
      ? ui.selected.filter((p) => p !== it.path)
      : [...ui.selected, it.path]
    emitPanel()
    return { toast: ui.selected.includes(it.path) ? `已选：${it.label}` : `已取消：${it.label}`, refresh: true }
  }

  const doDelete = async (paths) => {
    const picked = (Array.isArray(paths) ? paths.map(String) : []).filter((p) => state.allowlist.has(p))
    if (picked.length === 0) return { toast: '先点按钮选中要清理的项', refresh: true }
    const results = []
    for (const root of picked) {
      const r = rootFor(root)
      const excludes = (r && r.excludes) || []
      const res = await deleteRootContents(root, excludes)
      results.push({ root, ...res })
      if (res.ok) {
        state.allowlist.delete(root)
      }
    }
    const removedTotal = results.reduce((a, b) => a + (b.removed || 0), 0)
    ui.roots = ui.roots.filter((r) => state.allowlist.has(r.path))
    ui.selected = ui.selected.filter((p) => state.allowlist.has(p))
    ui.message = `已清理 ${results.filter((r) => r.ok).length} 项（${removedTotal} 个顶层项）`
    emitPanel()
    return { toast: `已清理 ${results.filter((r) => r.ok).length} 项`, refresh: true }
  }

  ctx.inject(['dshGo'], (ctx) => {
    if (!ctx.dshGo) return
    ctx.dshGo.panel('clean', {
      view: (scope, caps) => {
        const en = String(caps?.locale || '').startsWith('en')
        const t = (a, b) => (en ? b : a)
        return {
          v: 2,
          type: 'stack',
          title: t('环境清理', 'Proot Clean'),
          accent: 'teal',
          children: [
            { type: 'keyValue', items: [
              [t('状态', 'Status'), { $: 'data.status' }],
              [t('文件', 'Files'), { $: 'data.summary' }],
              [t('已选', 'Selected'), { $: 'data.selectedCount' }],
            ] },
            { type: 'progress', value: { $: 'data.progress' }, max: 100, label: { $: 'data.progressText' }, caption: t('扫描进度', 'Scan progress') },
            { type: 'callout', tone: 'info', text: { $: 'data.message' } },
            { type: 'actions', items: [
              { label: t('快速扫描', 'Quick Scan'), action: 'quick', icon: 'bolt', style: 'primary' },
              { label: t('删除全部', 'Delete All'), action: 'delete', icon: 'delete' },
            ] },
            { type: 'list', items: ITEMS.map((it) => ({
              title: { $: `data.labels.${it.key}` },
              subtitle: { $: `data.subs.${it.key}` },
              icon: it.key === 'trash' ? 'delete' : (it.key === 'tmp' ? 'warning' : 'archive'),
              tone: ui.selected.includes(it.path) ? 'good' : undefined,
              action: { id: 'toggle', args: { key: it.key } },
            })) },
            { type: 'callout', tone: 'warn', text: t(
              '点一项切换选中（✓ 已选 / ○ 未选），再点「删除全部」清理已选项的内容（目录本身保留）。\n推荐清理：可再生缓存，删后会自动重建。\n可清：Gradle 缓存，删后下次构建会重新下载或编译。\n谨慎：/tmp 可能含运行中会话的临时文件。\nGradle 已拆成 build-cache-1、wrapper/dists、modules-2 三项，以及「.gradle 其余」——只清这三项以外的 Gradle 文件。\n工作区（/root/workspace）垃圾由 AI 通过 proot_clean 工具列出并删除，该工具只接受工作区内的路径。',
              'Tap an item to toggle selection (✓ selected / ○ unselected), then Delete All wipes the contents of selected items (the directories stay).\nRecommended: regenerable caches, rebuilt automatically.\nOK: Gradle caches; the next build re-downloads or recompiles.\nCaution: /tmp may hold files of running sessions.\nGradle is split into build-cache-1, wrapper/dists, modules-2 and "other .gradle" — the latter only clears Gradle files outside those three.\nWorkspace (/root/workspace) garbage is listed and deleted by the AI via the proot_clean tool, which only accepts paths inside the workspace.') },
          ],
        }
      },
      data: (scope, emit) => {
        emitPanel.fn = emit
        emitPanel()
        return () => { if (emitPanel.fn === emit) emitPanel.fn = null }
      },
      actions: {
        quick: () => { doScan(); return { toast: '开始扫描', refresh: true } },
        toggle: (scope, event) => toggleSelect(event?.value?.key ?? event?.args?.key),
        delete: () => doDelete(ui.selected),
      },
    })
  })

  const defineTool = getDefineTool()
  if (typeof defineTool !== 'function' || !ctx.tools) return

  const objSchema = {
    type: 'object',
    properties: {
      paths: { type: 'array', items: { type: 'string' } },
      action: { type: 'string' },
      timeoutMs: { type: 'number' },
      cached: { type: 'boolean' },
    },
    additionalProperties: true,
  }
  const render = (_args, value) => textOf(value)

  ctx.tools.register(defineTool({
    name: 'proot_clean',
    description: `异步扫描/清理垃圾，不阻塞主线程。大目录（${SCAN_ROOTS.join('、')}）：action=scan 列出每个大目录的文件数与推荐度，AI 从中挑出 paths 后调用 action=delete 清空该目录内容（目录保留）。工作区 ${WORKSPACE} 的垃圾：action=workspace_scan 列出候选目录，AI 从中挑出 paths 后调用 action=workspace_delete 删除。action=status 看状态。只有经本插件扫描出的垃圾，其 shell 删除命令才会被拦截并强制走插件，其它删除不干预。`,
    parameters: {
      action: {
        type: 'string',
        description: 'scan（扫描大目录）| delete（清空大目录扫描结果里的 paths，仅清空内容）| workspace_scan（扫描工作区垃圾目录）| workspace_delete（删除工作区扫描结果里的 paths）| status（状态）',
        enum: ['scan', 'delete', 'workspace_scan', 'workspace_delete', 'status'],
      },
      paths: { type: 'array', items: { type: 'string' }, description: 'action=delete / workspace_delete 时选择要清理的路径数组（必须来自对应的 scan 结果）' },
      timeoutMs: { type: 'number', description: '扫描超时毫秒数，默认 30000，范围 1000-120000' },
      cached: { type: 'boolean', description: '保留兼容参数，默认 true' },
    },
    output: { schema: objSchema, render },
    timeoutMs: 130000,
    execute: async (args) => {
      const timeoutMs = Math.min(120000, Math.max(1000, Number(args.timeoutMs) || SCAN_TIMEOUT_MS))
      const action = args.action || 'status'
      if (action === 'status') {
        return {
          ok: true,
          action,
          workspace: WORKSPACE,
          gateArmed: state.armed,
          cachedAllowlist: state.allowlist.size,
          workspaceAllowlist: state.workspaceAllowlist.size,
          roots: ui.roots.map((r) => ({ path: r.path, key: r.key, files: r.files, dirs: r.dirs, timedOut: r.timedOut, recommend: r.recommend })),
          note: '扫描与删除在 worker 线程执行；只有经本插件扫描出的垃圾才拦截相关 shell 删除命令，其余不干预',
        }
      }
      if (action === 'scan') {
        const seq = ++ui.scanSeq
        const results = await scanRoots(timeoutMs, null)
        state.allowlist.clear()
        for (const r of results) if (r.files > 0) state.allowlist.set(r.path, true)
        if (state.allowlist.size > 0) state.armed = true
        if (seq === ui.scanSeq) {
          ui.roots = results
          ui.busy = false
          ui.progress = 100
          ui.progressText = `${results.length} / ${results.length}`
          emitPanel()
        }
        return {
          ok: true,
          action,
          roots: results,
          count: results.length,
          totalFiles: results.reduce((a, b) => a + (b.files || 0), 0),
          hint: 'AI 可从 roots 里挑出 paths，调用 action=delete 清空对应大目录内容',
        }
      }
      if (action === 'workspace_scan') {
        const result = await runWorker(WORKSPACE_WORKER_SRC, { mode: 'workspace_scan', timeoutMs }, timeoutMs)
        state.workspaceAllowlist.clear()
        if (result.ok) {
          for (const item of result.items || []) state.workspaceAllowlist.set(item.path, true)
          if (result.items && result.items.length) state.armed = true
          result.count = result.items.length
          result.totalSizeBytes = result.items.reduce((a, b) => a + (b.sizeBytes || 0), 0)
          result.hint = 'AI 可从 items 里挑出 paths，调用 action=workspace_delete 删除（仅限 /root/workspace）'
        }
        return result
      }
      if (action === 'workspace_delete') {
        const paths = Array.isArray(args.paths) ? args.paths.map(String) : []
        if (paths.length === 0) return { ok: false, error: '请先调用 action=workspace_scan 列出候选，再选 paths 删除' }
        const rejected = paths.filter((p) => !state.workspaceAllowlist.has(p))
        if (rejected.length > 0) return { ok: false, error: '这些路径不在工作区扫描结果里，拒绝删除', rejected, hint: '先调用 action=workspace_scan' }
        const result = await runWorker(WORKSPACE_WORKER_SRC, { mode: 'workspace_delete', paths, timeoutMs }, timeoutMs)
        for (const r of result.results || []) if (r.ok) state.workspaceAllowlist.delete(r.path)
        return result
      }
      // action === 'delete'
      const paths = Array.isArray(args.paths) ? args.paths.map(String) : []
      if (paths.length === 0) return { ok: false, error: '请先调用 action=scan 列出大目录，再选 paths 清理' }
      const rejected = paths.filter((p) => !state.allowlist.has(p))
      if (rejected.length > 0) return { ok: false, error: '这些路径不在大目录扫描结果里，拒绝清理', rejected, hint: '先调用 action=scan' }
      const results = []
      for (const root of paths) {
        const item = ITEMS.find((it) => it.path === root)
        const res = await deleteRootContents(root, (item && item.exclude) || [])
        results.push({ root, ...res })
        if (res.ok) state.allowlist.delete(root)
      }
      return { ok: true, action: 'delete', results, deleted: results.filter((r) => r.ok).length, remaining: state.allowlist.size }
    },
  }))
}
