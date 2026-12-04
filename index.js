/**
 * Host half of the task-float bundle (Windows only).
 *
 * Two jobs:
 * 1. Serve a tiny loopback JSON view model (running Agents + pending approvals)
 *    that the always-on-top sidecar polls, and accept its decisions.
 * 2. Claim `approval/request` while that sidecar is healthy, so the user can
 *    allow or reject a permission request directly in the topmost window.
 *    When the sidecar is absent, dead, or not polling, the listener delegates
 *    with `next()` and the normal browser answerer keeps working unchanged.
 *
 * The in-page `shell.overlay` panel of this same bundle is untouched; it keeps
 * showing running tasks in the DSH window, and approvals only reach it when the
 * sidecar is not answering.
 *
 * The sidecar keeps its own size and position in a small JSON preference file;
 * its settings drawer closes by itself a few seconds after it is opened; dragging snaps to screen edges and a bottom dock stays fully above the taskbar and the panel keeps a diagnosis log.
 * (The drawer is attached only while opened.)
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Windows PowerShell script that renders the always-on-top window. */
const SIDECAR_SCRIPT = fileURLToPath(new URL('./sidecar/panel.ps1', import.meta.url))
/** A sidecar that has not polled for this long counts as unhealthy. */
const HEALTHY_POLL_MS = 6000
/** Consecutive spawn failures before giving up until the next plugin load. */
const MAX_RESTARTS = 6
/** Sent to the sidecar when the Host cannot decide an approval anymore. */
const FALLBACK = Symbol('sidecar-fallback')
/** Slash command the sidebar buttons execute to open the window and edit config. */
const COMMAND_NAME = 'taskfloat'
/** How long a finished task stays visible in the window. */
const FINISHED_TTL_MS = 30 * 60 * 1000
/** Maximum finished rows rendered at once. */
const FINISHED_LIMIT = 5
/** Host-owned preferences (whether the window opens with DSH). */
const PREFS_DIR = join(process.env.LOCALAPPDATA || homedir(), 'dsh-task-float')
const PREFS_FILE = join(PREFS_DIR, 'host-prefs.json')

/** The sidebar action needs the command registry; everything else is events. */
export const inject = ['commands']

const COPY = {
  title: 'DSH任务浮窗',
  confirm: '需要确认',
  allow: '允许一次',
  deny: '拒绝',
  running: (count) => `${count} 运行中`,
  pending: (count) => `${count} 待确认`,
  both: (pending, running) => `${pending} 待确认 · ${running} 运行中`,
  idle: '空闲',
  empty: '暂无进行中的任务',
  subagent: '子代理',
  runningFor: (text) => `已运行 ${text}`,
  doneFor: (text) => `已完成 · 用时 ${text}`,
  doneCount: (count) => `${count} 已完成`,
  ungrouped: '未分组',
  sessionFallback: '未命名会话',
  settings: '面板设置',
  size: '面板大小',
  width: '浮窗宽度',
  snapHide: '吸附隐藏',
  snapHideHint: '吸附到屏幕边缘后，闲置 5 秒自动缩成状态图标条，点击即可恢复。',
  soundDone: '任务完成时播放音效',
  soundApproval: '权限申请时播放音效',
  soundHint: '使用系统提示音（Windows\Media），浮窗关闭时不会响。',
  opacity: '背景透明度',
  hint: '拖动标题栏移动浮窗',
  seconds: (value) => `${value} 秒`,
  minutes: (value) => `${value} 分钟`,
  hours: (value) => `${value} 小时`,
}

/**
 * One loopback bridge between the Host state and the sidecar window.
 * Exported separately from {@link apply} so a local smoke test can drive the
 * state/decision protocol without a browser.
 */
export class SidecarBridge {
  /**
   * @param {object} ctx - owning Cordis context.
   */
  constructor(ctx) {
    this.ctx = ctx
    this.token = randomBytes(24).toString('hex')
    this.approvals = new Map()
    this.pendingSeq = 0
    this.revision = 0
    this.lastPoll = 0
    this.port = 0
    this.server = undefined
    this.child = undefined
    this.restarts = 0
    this.restartTimer = undefined
    this.runningSince = new Map()
    /** Last known display title per Session, so a finished row keeps its name. */
    this.titles = new Map()
    /** Last known workspace title per Session. */
    this.workspaces = new Map()
    /** Finished tasks kept visible until the user is back in DSH (id -> record). */
    this.finished = new Map()
    this.stopping = false
    /* Closed by the user: stop answering approvals and stop respawning the window. */
    this.paused = false
    /* Whether the window opens together with DSH (user preference, default on). */
    this.prefs = this.readPrefs()
    this.disposers = []
  }

  /**
   * Read Host-owned preferences; unreadable or malformed files fall back to defaults.
   * @returns {{ autoStart: boolean }} resolved preferences.
   */
  readPrefs() {
    try {
      const parsed = JSON.parse(readFileSync(PREFS_FILE, 'utf8'))
      return { autoStart: parsed?.autoStart !== false }
    } catch (error) {
      return { autoStart: true }
    }
  }

  /** Persist Host-owned preferences (best effort: a read-only profile keeps the default). */
  savePrefs() {
    try {
      mkdirSync(PREFS_DIR, { recursive: true })
      writeFileSync(PREFS_FILE, JSON.stringify({ autoStart: this.prefs.autoStart !== false }), 'utf8')
    } catch (error) {
      this.log('warn', `cannot save preferences: ${String(error?.message ?? error)}`)
    }
  }

  /**
   * Install listeners, start the loopback server, and launch the sidecar.
   * @returns disposal callback owned by the plugin context.
   */
  start() {
    /* Running time is measured from the current turn start; a status transition
     * or the first observation seeds it when the log predates this listener. */
    this.disposers.push(this.ctx.on('session/event', (session, event) => {
      try {
        const sessionId = session?.id
        if (sessionId === undefined || event === null || typeof event !== 'object') return
        const key = String(sessionId)
        const type = String(event.type ?? '')
        if (type === 'turn/start' && typeof event.time === 'number') {
          this.runningSince.set(key, event.time)
          this.finished.delete(key)
        } else if (type === 'turn/end') {
          this.markFinished(key)
        }
      } catch (error) {
        /* Timing bookkeeping is cosmetic only. */
      }
    }))
    this.disposers.push(this.ctx.on('agent/status', (payload) => {
      try {
        const agent = payload?.agent
        const key = String(agent?.id ?? '')
        if (key === '') return
        if (payload?.status === 'running') {
          this.finished.delete(key)
          if (!this.runningSince.has(key)) this.runningSince.set(key, Date.now())
        } else {
          this.markFinished(key)
        }
      } catch (error) {
        /* Timing bookkeeping is cosmetic only. */
      }
    }))
    this.disposers.push(this.ctx.on('agent/disposed', (payload) => {
      try {
        const key = String(payload?.agent?.id ?? '')
        if (key !== '') this.markFinished(key)
      } catch (error) {
        /* Timing bookkeeping is cosmetic only. */
      }
    }))
    /* Prepend so a healthy sidecar answers before the browser bridge claims it. */
    this.disposers.push(this.ctx.on('approval/request', (request, next) => this.askApproval(request, next), { prepend: true }))

    this.server = createServer((request, response) => {
      void this.handle(request, response)
    })
    this.server.on('error', (error) => {
      this.log('warn', `loopback server error: ${String(error?.message ?? error)}`)
    })
    this.server.listen(0, '127.0.0.1', () => {
      const address = this.server?.address()
      if (address !== null && typeof address === 'object') {
        this.port = address.port
        this.log('info', `state server listening on 127.0.0.1:${this.port}`)
        if (this.prefs.autoStart) {
          this.spawnSidecar()
        } else {
          this.log('info', 'auto-start is off in the plugin settings; window stays closed until asked')
        }
      }
    })

    return () => this.stop()
  }

  /** Tear everything down: listeners, waiting approvals, sidecar, server. */
  stop() {
    this.stopping = true
    for (const dispose of this.disposers.splice(0)) {
      try { dispose() } catch (error) { /* ignore unload races */ }
    }
    this.settleAll(FALLBACK)
    this.killSidecar()
    if (this.restartTimer !== undefined) {
      try { clearTimeout(this.restartTimer) } catch (error) { /* already fired */ }
      this.restartTimer = undefined
    }
    try { this.server?.close() } catch (error) { /* already closed */ }
    this.server = undefined
  }

  log(level, message) {
    try {
      this.ctx.logger?.[level]?.('task-float: ' + message)
    } catch (error) {
      /* Logging must never break the bridge. */
    }
  }

  /* ---------------------------------------------------------------- sidecar */

  /** Launch `powershell.exe` with the panel script once the port is known. */
  spawnSidecar() {
    if (this.stopping || this.paused || this.child !== undefined || this.port === 0) return
    const args = [
      '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
      '-File', SIDECAR_SCRIPT,
      '-Port', String(this.port),
      '-Token', this.token,
    ]
    let child
    try {
      child = spawn('powershell.exe', args, { windowsHide: true, stdio: 'ignore' })
    } catch (error) {
      this.log('warn', `cannot start the sidecar: ${String(error?.message ?? error)}`)
      return
    }
    this.child = child
    child.on('error', (error) => {
      try {
        if (this.child === child) this.child = undefined
        this.log('warn', `sidecar failed: ${String(error?.message ?? error)}`)
        this.restartLater()
      } catch (inner) {
        /* A plugin callback must never surface as a Host-level exception. */
      }
    })
    child.on('exit', () => {
      try {
        if (this.child !== child) return
        this.child = undefined
        this.settleAll(FALLBACK)
        if (!this.stopping) this.restartLater()
      } catch (inner) {
        /* A plugin callback must never surface as a Host-level exception. */
      }
    })
  }

  /** Retry the sidecar a bounded number of times. */
  restartLater() {
    if (this.stopping || this.paused || this.restarts >= MAX_RESTARTS) return
    this.restarts += 1
    const delay = Math.min(1000 * 2 ** (this.restarts - 1), 15000)
    /* Plain Node timers: the Cordis `timer` service is only reachable when it is
     * declared in `inject`, and an exit handler must never throw into the Host. */
    const timer = setTimeout(() => {
      this.restartTimer = undefined
      try {
        this.spawnSidecar()
      } catch (error) {
        this.log('warn', `sidecar restart failed: ${String(error?.message ?? error)}`)
      }
    }, delay)
    if (typeof timer.unref === 'function') timer.unref()
    this.restartTimer = timer
  }

  /** Terminate the sidecar process if it is alive. */
  killSidecar() {
    const child = this.child
    this.child = undefined
    if (child === undefined) return
    try { child.kill() } catch (error) { /* already gone */ }
  }

  /** @returns whether the sidecar process exists and polled recently. */
  sidecarHealthy() {
    return !this.paused && this.child !== undefined && Date.now() - this.lastPoll <= HEALTHY_POLL_MS
  }

  /**
   * Close the window from the user's request: release waiting approvals back to
   * the browser answerer and stop respawning until the sidebar button resumes it.
   * @returns whether a running window was stopped.
   */
  pause() {
    const wasRunning = this.child !== undefined
    this.paused = true
    this.settleAll(FALLBACK)
    this.killSidecar()
    if (this.restartTimer !== undefined) {
      try { clearTimeout(this.restartTimer) } catch (error) { /* already fired */ }
      this.restartTimer = undefined
    }
    this.log('info', 'window closed by the user; approvals fall back to the in-app prompt')
    return wasRunning
  }

  /**
   * Open (or re-open) the always-on-top window.
   * @returns whether a spawn was requested.
   */
  resume() {
    this.paused = false
    this.restarts = 0
    if (this.port === 0) return false
    this.spawnSidecar()
    this.log('info', 'window opened from the sidebar action')
    return true
  }

  /** @returns the user-facing result of one `/taskfloat` invocation. */
  command(rawInput) {
    const action = String(rawInput ?? '').trim().toLowerCase()
    if (action === 'close') {
      this.pause()
      return { kind: 'success', text: '置顶窗已关闭；权限申请会回到对话内的提示。' }
    }
    if (action === '' || action === 'open') {
      return this.resume()
        ? { kind: 'success', text: '置顶窗已打开。' }
        : { kind: 'error', text: '置顶窗还没准备好，请稍后再试。' }
    }
    /* Machine-readable answers: the config panel parses these lines. */
    if (action === 'config') {
      return { kind: 'success', text: `autostart=${this.prefs.autoStart ? 'on' : 'off'}` }
    }
    const autoStart = /^autostart\s+(on|off|true|false|1|0)$/.exec(action)
    if (autoStart !== null) {
      this.prefs.autoStart = !/^(off|false|0)$/.test(autoStart[1])
      this.savePrefs()
      return {
        kind: 'success',
        text: `autostart=${this.prefs.autoStart ? 'on' : 'off'}`,
      }
    }
    return { kind: 'error', text: '用法：/taskfloat [open|close|config|autostart on|off]' }
  }

  /* -------------------------------------------------------------- approvals */

  /**
   * Answer one approval request from the sidecar, or delegate to the next answerer.
   * @param {object} request - ApprovalRequestEvent payload.
   * @param {() => Promise<unknown>} next - downstream answerer chain.
   * @returns {Promise<unknown>} closed approval outcome.
   */
  async askApproval(request, next) {
    if (!this.sidecarHealthy()) return next()
    const id = 'ap-' + String(++this.pendingSeq)
    const agent = request?.agent
    const toolName = typeof request?.toolName === 'string' && request.toolName !== ''
      ? request.toolName
      : '权限申请'
    const entry = {
      id,
      toolName,
      detail: this.reasonOf(request),
      session: this.titleOf(agent),
      createdAt: Date.now(),
      settled: false,
      resolve: undefined,
      cleanup: undefined,
    }
    const decided = new Promise((resolve) => {
      entry.resolve = (value) => {
        if (entry.settled) return
        entry.settled = true
        resolve(value)
      }
    })
    this.approvals.set(id, entry)
    const signal = request?.signal
    if (signal !== undefined && typeof signal.addEventListener === 'function') {
      const onAbort = () => entry.resolve('cancelled')
      signal.addEventListener('abort', onAbort, { once: true })
      entry.cleanup = () => {
        try { signal.removeEventListener('abort', onAbort) } catch (error) { /* ignore */ }
      }
    }
    this.log('info', `pending approval ${id} (${toolName}) handed to the sidecar`)
    let outcome
    try {
      outcome = await decided
    } finally {
      this.approvals.delete(id)
      entry.cleanup?.()
    }
    if (outcome === FALLBACK) {
      this.log('info', `sidecar is gone; delegating approval ${id} to the next answerer`)
      return next()
    }
    if (outcome === 'cancelled') return 'cancelled'
    this.log('info', `sidecar answered approval ${id}: ${String(outcome)}`)
    return outcome
  }

  /**
   * Resolve one waiting approval from a sidecar decision.
   * @param {string} id - pending approval id.
   * @param {string} decision - `allow` or `deny`.
   * @returns whether the decision was applied.
   */
  decide(id, decision) {
    const entry = this.approvals.get(id)
    if (entry === undefined || entry.settled) return false
    entry.resolve(decision === 'deny' ? 'rejected' : 'allowed-once')
    return true
  }

  /** Release every waiting approval with one value. */
  settleAll(value) {
    for (const entry of [...this.approvals.values()]) {
      try { entry.resolve(value) } catch (error) { /* ignore */ }
    }
    this.approvals.clear()
  }

  /** @returns a short human-readable reason for a request. */
  reasonOf(request) {
    const display = request?.displayReason
    if (display !== null && typeof display === 'object') {
      for (const key of ['zh', 'zh-CN', 'zh-Hans', 'en']) {
        const text = display[key]
        if (typeof text === 'string' && text !== '') return text
      }
    }
    if (typeof request?.reason === 'string' && request.reason !== '') return request.reason
    return ''
  }

  /* ------------------------------------------------------------- view model */

  /** @returns the live Agent roster, or an empty list. */
  agents() {
    try {
      const service = this.ctx.get('agents')
      const list = service?.list?.()
      return Array.isArray(list) ? list : []
    } catch (error) {
      return []
    }
  }

  /**
   * Current title of one live Agent's Session.
   * @param {object} agent - live Agent.
   * @returns display title, or undefined before a title exists.
   */
  titleOf(agent) {
    const session = agent?.session
    if (session === undefined) return undefined
    try {
      const titles = this.ctx.get('sessionTitle')
      const snapshot = titles?.get?.(session)
      if (typeof snapshot?.title === 'string' && snapshot.title !== '') return snapshot.title
    } catch (error) {
      /* Fall through to the path-based label. */
    }
    const cwd = session?.header?.cwd
    if (typeof cwd === 'string' && cwd !== '') {
      try { return basename(cwd) } catch (error) { return cwd }
    }
    return COPY.sessionFallback
  }

  /**
   * Elapsed text for one interval, shared by running and finished rows.
   * @param {number} started - epoch milliseconds when work started.
   * @param {number} ended - epoch milliseconds when it stopped.
   * @returns formatted duration text.
   */
  elapsedOf(started, ended) {
    const seconds = Math.max(0, Math.floor((ended - started) / 1000))
    if (seconds < 60) return COPY.seconds(seconds)
    if (seconds < 3600) return COPY.minutes(Math.floor(seconds / 60))
    return COPY.hours(Math.floor(seconds / 3600))
  }

  /**
   * Display workspace for one Session: exact membership first, then the longest
   * matching workspace path, then the directory basename.
   * @param {object} session - Session to place.
   * @returns workspace title, or undefined when nothing identifies it.
   */
  workspaceOf(session) {
    const key = String(session?.id ?? '')
    const cwd = session?.header?.cwd
    try {
      const workspaces = this.ctx.get('workspaceRegistry')?.list?.() ?? []
      if (key !== '') {
        for (const workspace of workspaces) {
          if (Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(key)) {
            return typeof workspace.title === 'string' ? workspace.title : undefined
          }
        }
      }
      const normalize = (value) => String(value ?? '').replace(/[\\/]+$/, '').toLowerCase()
      const target = normalize(cwd)
      if (target !== '') {
        let best
        let bestLength = -1
        for (const workspace of workspaces) {
          const candidate = normalize(workspace?.path)
          if (candidate === '') continue
          const matches = target === candidate || target.startsWith(candidate + '\\') || target.startsWith(candidate + '/')
          if (matches && candidate.length > bestLength) {
            best = workspace
            bestLength = candidate.length
          }
        }
        if (best !== undefined) return typeof best.title === 'string' ? best.title : undefined
      }
    } catch (error) {
      /* Grouping falls back to the directory name. */
    }
    if (typeof cwd !== 'string' || cwd === '') return undefined
    try {
      return basename(cwd)
    } catch (error) {
      return cwd
    }
  }

  /**
   * Keep one just-finished Agent visible as "已完成" until the user is back in DSH.
   * @param {string} key - string Session id.
   */
  markFinished(key) {
    const started = this.runningSince.get(key)
    this.runningSince.delete(key)
    if (typeof started !== 'number' || this.finished.has(key)) return
    const agent = this.agentOf(key)
    const session = agent?.session
    const title = this.titles.get(key)
      ?? (agent === undefined ? undefined : this.titleOf(agent))
      ?? COPY.sessionFallback
    const workspace = this.workspaces.get(key)
      ?? (session === undefined ? undefined : this.workspaceOf(session))
      ?? COPY.ungrouped
    this.finished.set(key, { id: key, title, workspace, started, finishedAt: Date.now() })
    this.log('info', `task finished: ${title}`)
  }

  /**
   * Live Agent by Session id, when one is still attached.
   * @param {string} key - string Session id.
   * @returns the Agent, or undefined.
   */
  agentOf(key) {
    try {
      return this.ctx.get('agents')?.get?.(key)
    } catch (error) {
      return undefined
    }
  }

  /**
   * Drop every finished row (the user is back in DSH and has seen them).
   * @returns number of cleared rows.
   */
  acknowledgeFinished() {
    const count = this.finished.size
    this.finished.clear()
    if (count > 0) this.log('info', `cleared ${count} finished task(s) after returning to DSH`)
    return count
  }

  /**
   * Elapsed running time of one Agent, seeding the start time on first sight.
   * @param {object} agent - running Agent.
   * @param {number} now - current epoch milliseconds.
   * @returns formatted "running for" text.
   */
  runningText(agent, now) {
    const key = String(agent?.id ?? '')
    let started = this.runningSince.get(key)
    if (typeof started !== 'number') {
      started = this.turnStartOf(agent) ?? now
      this.runningSince.set(key, started)
    }
    return COPY.runningFor(this.elapsedOf(started, now))
  }

  /**
   * Best-effort durable turn start for an Agent whose log predates our listener.
   * @param {object} agent - live Agent.
   * @returns epoch milliseconds of the latest `turn/start`, or undefined.
   */
  turnStartOf(agent) {
    try {
      const events = agent?.session?.events
      if (!Array.isArray(events)) return undefined
      for (let index = events.length - 1; index >= 0 && index >= events.length - 200; index -= 1) {
        const event = events[index]
        if (event?.type === 'turn/start' && typeof event.time === 'number') return event.time
      }
    } catch (error) {
      /* A log read failure only costs timing precision. */
    }
    return undefined
  }

  /** Build the JSON payload the sidecar renders. */
  view() {
    const now = Date.now()
    const pending = [...this.approvals.values()]
      .filter((entry) => !entry.settled)
      .sort((left, right) => left.createdAt - right.createdAt)
      .map((entry) => ({
        id: entry.id,
        badge: COPY.confirm,
        title: entry.toolName,
        detail: entry.detail,
        session: entry.session === undefined ? '' : entry.session,
        allow: COPY.allow,
        deny: COPY.deny,
      }))
    /* Rows are grouped by workspace, in first-seen order (a tree: workspace row
     * above its tasks). Approvals stay ungrouped at the top of the window. */
    const groups = new Map()
    const groupFor = (title) => {
      const key = typeof title === 'string' && title !== '' ? title : COPY.ungrouped
      let group = groups.get(key)
      if (group === undefined) {
        group = { title: key, running: [], finished: [] }
        groups.set(key, group)
      }
      return group
    }
    let runningCount = 0
    for (const agent of this.agents()) {
      if (agent?.status !== 'running') continue
      const session = agent.session
      const title = this.titleOf(agent)
      const resolved = title === undefined ? COPY.sessionFallback : title
      const key = agent?.id === undefined ? '' : String(agent.id)
      const workspace = this.workspaceOf(session)
      if (key !== '') {
        this.titles.set(key, resolved)
        if (workspace !== undefined) this.workspaces.set(key, workspace)
      }
      groupFor(workspace).running.push({
        id: key,
        title: resolved,
        detail: this.runningText(agent, now),
        tag: session?.header?.origin === 'subagent' ? COPY.subagent : '',
      })
      runningCount += 1
    }
    /* Finished tasks stay visible (newest first) inside their workspace group. */
    const cutoff = now - FINISHED_TTL_MS
    const done = []
    for (const [key, entry] of [...this.finished]) {
      if (entry.finishedAt < cutoff) {
        this.finished.delete(key)
        continue
      }
      done.push(entry)
    }
    done.sort((left, right) => right.finishedAt - left.finishedAt)
    const visible = done.slice(0, FINISHED_LIMIT)
    for (const entry of visible) {
      groupFor(entry.workspace).finished.push({
        id: entry.id,
        title: entry.title,
        detail: COPY.doneFor(this.elapsedOf(entry.started, entry.finishedAt)),
      })
    }
    const groupList = [...groups.values()]
    const pendingCount = pending.length
    const finishedCount = visible.length
    const meta = pendingCount > 0 && runningCount > 0
      ? COPY.both(pendingCount, runningCount)
      : pendingCount > 0
        ? COPY.pending(pendingCount)
        : runningCount > 0
          ? COPY.running(runningCount)
          : finishedCount > 0 ? COPY.doneCount(finishedCount) : COPY.idle
    this.revision += 1
    return {
      rev: this.revision,
      tone: pendingCount > 0 ? 'warn' : runningCount > 0 ? 'ok' : 'idle',
      header: { title: COPY.title, meta },
      ui: {
        settings: COPY.settings,
        size: COPY.size,
        width: COPY.width,
        opacity: COPY.opacity,
        snapHide: COPY.snapHide,
        snapHideHint: COPY.snapHideHint,
        soundDone: COPY.soundDone,
        soundApproval: COPY.soundApproval,
        soundHint: COPY.soundHint,
        hint: COPY.hint,
      },
      approvals: pending,
      groups: groupList,
      /* Flat mirrors keep an older sidecar script rendering while both halves
       * are not yet on the same code generation. */
      running: groupList.flatMap((group) => group.running),
      finished: groupList.flatMap((group) => group.finished),
      empty: pendingCount === 0 && runningCount === 0 && finishedCount === 0 ? COPY.empty : '',
    }
  }

  /* ----------------------------------------------------------------- server */

  /**
   * Route one loopback request. Every request must carry the token.
   * @param {import('node:http').IncomingMessage} request - request.
   * @param {import('node:http').ServerResponse} response - response.
   */
  async handle(request, response) {
    const send = (status, payload) => {
      try {
        const body = JSON.stringify(payload)
        response.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Length': Buffer.byteLength(body),
        })
        response.end(body)
      } catch (error) {
        /* The peer may have gone away mid-write. */
      }
    }
    try {
      const url = new URL(String(request.url ?? '/'), 'http://127.0.0.1')
      if (url.searchParams.get('token') !== this.token) {
        send(403, { ok: false, error: 'forbidden' })
        return
      }
      if (request.method === 'GET' && url.pathname === '/state') {
        this.lastPoll = Date.now()
        send(200, this.view())
        return
      }
      if (request.method === 'POST' && url.pathname === '/decision') {
        const payload = await this.readJson(request)
        const id = typeof payload?.id === 'string' ? payload.id : ''
        const decision = payload?.decision === 'deny' ? 'deny' : 'allow'
        const applied = id !== '' && this.decide(id, decision)
        this.log('info', `decision ${JSON.stringify(id)} ${decision} applied=${String(applied)}`)
        this.lastPoll = Date.now()
        send(applied ? 200 : 409, { ok: applied })
        return
      }
      if (request.method === 'POST' && url.pathname === '/ack-finished') {
        const cleared = this.acknowledgeFinished()
        this.lastPoll = Date.now()
        send(200, { ok: true, cleared })
        return
      }
      if (request.method === 'POST' && url.pathname === '/close') {
        this.lastPoll = Date.now()
        send(200, { ok: true })
        /* Answer first, then release the window and the claims it was answering. */
        setTimeout(() => {
          try { this.pause() } catch (error) { /* already closed */ }
        }, 50)
        return
      }
      send(404, { ok: false, error: 'not found' })
    } catch (error) {
      this.log('warn', `request failed: ${String(error?.message ?? error)}`)
      send(500, { ok: false, error: 'internal' })
    }
  }

  /**
   * Read one bounded JSON request body.
   * @param {import('node:http').IncomingMessage} request - request.
   * @returns parsed payload, or undefined.
   */
  readJson(request) {
    return new Promise((resolve) => {
      const chunks = []
      let size = 0
      request.on('data', (chunk) => {
        size += chunk.length
        if (size > 16 * 1024) {
          resolve(undefined)
          request.destroy()
          return
        }
        chunks.push(chunk)
      })
      request.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch (error) {
          resolve(undefined)
        }
      })
      request.on('error', () => resolve(undefined))
    })
  }
}

/**
 * Process-wide registry of live bridges. Hot module replacement can install a
 * fresh module generation without disposing the previous one, so a new
 * generation retires every older bridge (and its sidecar child) first. Without
 * this, stale instances keep servers, timers and windows alive.
 */
const BRIDGES_KEY = Symbol.for('@local/dsh-task-float/bridges')

function liveBridges() {
  const existing = globalThis[BRIDGES_KEY]
  if (Array.isArray(existing)) return existing
  const created = []
  globalThis[BRIDGES_KEY] = created
  return created
}

/**
 * Install the Windows-only always-on-top bridge.
 * @param {object} ctx - owning Cordis context.
 */
export function apply(ctx) {
  if (process.platform !== 'win32') {
    try {
      ctx.logger?.info?.('task-float: the always-on-top sidecar is Windows-only; the in-page panel stays active')
    } catch (error) {
      /* Logging is optional. */
    }
    return
  }
  const bridges = liveBridges()
  for (const previous of bridges.splice(0)) {
    try { previous.stop() } catch (error) { /* stale generation */ }
  }
  const bridge = new SidecarBridge(ctx)
  bridges.push(bridge)
  ctx.effect(() => {
    bridge.start()
    /* The sidebar button executes this command: it is the client-callable entry
     * point for opening the window again after the user closed it. */
    let disposeCommand
    try {
      disposeCommand = ctx.commands.register({
        definitionId: 'task-float:window',
        name: COMMAND_NAME,
        description: '打开或关闭任务浮窗的置顶窗口',
        input: { hint: '[open|close]' },
        recordInput: false,
        handler: (invocation) => {
          try {
            return bridge.command(invocation?.rawInput)
          } catch (error) {
            return { kind: 'error', text: '任务浮窗操作失败：' + String(error?.message ?? error) }
          }
        },
      })
    } catch (error) {
      try {
        ctx.logger?.warn?.('task-float: cannot register the /' + COMMAND_NAME + ' command: ' + String(error?.message ?? error))
      } catch (inner) {
        /* Logging is optional. */
      }
    }
    return () => {
      try { disposeCommand?.() } catch (error) { /* already disposed */ }
      try { bridge.stop() } catch (error) { /* already stopped */ }
      const index = bridges.indexOf(bridge)
      if (index >= 0) bridges.splice(index, 1)
    }
  }, 'task-float: always-on-top sidecar')
}
