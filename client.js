/**
 * Task float: a frame-wide floating panel over a running Session list.
 *
 * It registers one `shell.overlay` entry (a root-scoped list seat above every
 * column) and reads only the framework-provided standard props:
 * `useSessions` (Session catalog rows) and `useSessionStatus` (per-Session
 * running state plus the highest-precedence pending interaction). Nothing here
 * asks for new authority: rows are read-only, and opening one reuses the
 * existing Workspace navigation action.
 */
window.__ModuleLoader__.load({
  id: '@ibmccf/dsh-task-float',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Client locale namespace owned by this bundle. */
    const NS = 'taskFloat'
    /** Browser-local preference key (size, position, collapsed state). */
    const STORAGE_KEY = 'dsh-task-float:v1'
    const DEFAULT_SCALE = 1
    const MIN_SCALE = 0.6
    const MAX_SCALE = 2
    const SCALE_STEP = 0.05
    const BASE_WIDTH = 312
    const MAX_RUNNING_ROWS = 6
    const MARGIN = 8
    /** First-run vertical offset: clears the in-frame title bar and header controls. */
    const DEFAULT_TOP = 92

    const zh = {
      'title': 'DSH任务浮窗',
      'meta.run': '{count} 运行中',
      'meta.pending': '{count} 待确认',
      'meta.both': '{pending} 待确认 · {running} 运行中',
      'meta.idle': '空闲',
      'pending.heading': '需要确认',
      'pending.approval': '权限申请待确认',
      'pending.question': '等待你的回答',
      'pending.planReview': '计划待确认',
      'pending.other': '等待你的处理',
      'settings.title': '面板设置',
      'settings.scale': '面板大小',
      'settings.reset': '恢复默认',
      'settings.hint': '拖动标题栏可移动浮窗',
      'empty.title': '暂无进行中的任务',
      'row.updated': '最后活动 {time}前',
      'row.subagent': '子代理',
      'row.open': '打开该会话',
      'row.more': '另有 {count} 个运行中',
      'action.collapse': '收起',
      'action.expand': '展开',
      'action.settings': '设置',
      'action.closeSettings': '关闭设置',
      'action.openWindow': '打开任务浮窗',
      'action.openFailed': '打开失败，请再试一次',
      'config.title': 'DSH任务浮窗设置',
      'config.nav': 'DSH任务浮窗',
      'config.autoStart': '启动 DSH 时自动打开浮窗',
      'config.on': '已开启',
      'config.off': '已关闭',
      'config.loading': '读取中…',
      'config.saving': '保存中…',
      'config.saveFailed': '保存失败，请重试',
      'config.sectionIntro': '关闭浮窗只影响本次运行；自动开启决定下次启动 DSH 时是否打开。',
      'config.floatHint': '面板大小与背景透明度在浮窗右上角「...」里调整。',
      'unit.s': '{n} 秒',
      'unit.m': '{n} 分钟',
      'unit.h': '{n} 小时',
    }

    const en = {
      'title': 'DSH task float',
      'meta.run': '{count} running',
      'meta.pending': '{count} pending',
      'meta.both': '{pending} pending · {running} running',
      'meta.idle': 'Idle',
      'pending.heading': 'Needs confirm',
      'pending.approval': 'Permission request pending',
      'pending.question': 'Waiting for your answer',
      'pending.planReview': 'Plan awaiting review',
      'pending.other': 'Waiting for you',
      'settings.title': 'Panel settings',
      'settings.scale': 'Panel size',
      'settings.reset': 'Reset',
      'settings.hint': 'Drag the header to move the panel',
      'empty.title': 'No task is running',
      'row.updated': 'Active {time} ago',
      'row.subagent': 'subagent',
      'row.open': 'Open this session',
      'row.more': '{count} more running',
      'action.collapse': 'Collapse',
      'action.expand': 'Expand',
      'action.settings': 'Settings',
      'action.closeSettings': 'Close settings',
      'action.openWindow': 'Open task float window',
      'action.openFailed': 'Could not open, try again',
      'config.title': 'DSH task float settings',
      'config.nav': 'DSH task float',
      'config.autoStart': 'Open the window when DSH starts',
      'config.on': 'On',
      'config.off': 'Off',
      'config.loading': 'Loading…',
      'config.saving': 'Saving…',
      'config.saveFailed': 'Could not save, try again',
      'config.sectionIntro': 'Closing the window only affects this run; auto-start decides the next DSH launch.',
      'config.floatHint': 'Panel size and background opacity live in the window menu ("...").',
      'unit.s': '{n}s',
      'unit.m': '{n}m',
      'unit.h': '{n}h',
    }

    /** Empty catalog used only when a framework seat is unexpectedly absent. */
    const EMPTY_LIST = Object.freeze({ ids: [], byId: {}, phase: 'empty', projectionsBySession: {} })
    const EMPTY_STATUS = new Map()

    const CSS = `
.dsh-tf-root {
  position: absolute;
  z-index: 2;
  display: flex;
  flex-direction: column;
  width: calc(312px * var(--dsh-tf-s, 1));
  max-width: calc(100vw - 24px);
  background: var(--dsw-alias-bg-overlay, #1f1f24);
  color: var(--dsw-alias-label-primary, #eaeaea);
  border: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.28));
  border-radius: calc(12px * var(--dsh-tf-s, 1));
  box-shadow: 0 calc(10px * var(--dsh-tf-s, 1)) calc(30px * var(--dsh-tf-s, 1)) rgba(0, 0, 0, 0.26);
  font-size: calc(12.5px * var(--dsh-tf-s, 1));
  line-height: 1.45;
  outline: none;
  overflow: hidden;
  user-select: none;
}
.dsh-tf-header {
  display: flex;
  align-items: center;
  gap: calc(7px * var(--dsh-tf-s, 1));
  padding: calc(6px * var(--dsh-tf-s, 1)) calc(6px * var(--dsh-tf-s, 1)) calc(6px * var(--dsh-tf-s, 1)) calc(10px * var(--dsh-tf-s, 1));
  cursor: grab;
  touch-action: none;
}
.dsh-tf-root[data-dragging='true'] .dsh-tf-header { cursor: grabbing; }
.dsh-tf-heading {
  display: flex;
  align-items: baseline;
  gap: calc(6px * var(--dsh-tf-s, 1));
  min-width: 0;
  flex: 1 1 auto;
}
.dsh-tf-name {
  font-weight: 600;
  white-space: nowrap;
  letter-spacing: 0.2px;
}
.dsh-tf-meta {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95));
  font-size: calc(11px * var(--dsh-tf-s, 1));
}
.dsh-tf-actions {
  display: flex;
  align-items: center;
  gap: calc(2px * var(--dsh-tf-s, 1));
  flex: 0 0 auto;
}
.dsh-tf-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: calc(22px * var(--dsh-tf-s, 1));
  height: calc(22px * var(--dsh-tf-s, 1));
  padding: 0;
  border: 0;
  border-radius: calc(6px * var(--dsh-tf-s, 1));
  background: transparent;
  color: var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95));
  cursor: pointer;
}
.dsh-tf-btn:hover,
.dsh-tf-btn[aria-expanded='true'] {
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.16));
  color: var(--dsw-alias-label-primary, #eaeaea);
}
.dsh-tf-btn:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #5b7cfa);
  outline-offset: 1px;
}
.dsh-tf-icon {
  display: block;
  width: calc(14px * var(--dsh-tf-s, 1));
  height: calc(14px * var(--dsh-tf-s, 1));
}
.dsh-tf-body {
  display: flex;
  flex-direction: column;
  gap: calc(2px * var(--dsh-tf-s, 1));
  max-height: min(calc(340px * var(--dsh-tf-s, 1)), 62vh);
  padding: calc(4px * var(--dsh-tf-s, 1));
  overflow-y: auto;
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.28));
}
.dsh-tf-body::-webkit-scrollbar { width: calc(8px * var(--dsh-tf-s, 1)); }
.dsh-tf-body::-webkit-scrollbar-thumb {
  background: var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.4));
  border-radius: 999px;
}
.dsh-tf-row {
  display: flex;
  flex-direction: column;
  gap: calc(2px * var(--dsh-tf-s, 1));
  width: 100%;
  padding: calc(6px * var(--dsh-tf-s, 1)) calc(7px * var(--dsh-tf-s, 1));
  border: 0;
  border-radius: calc(8px * var(--dsh-tf-s, 1));
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dsh-tf-row:hover { background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.12)); }
.dsh-tf-row:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #5b7cfa);
  outline-offset: -2px;
}
.dsh-tf-pending {
  background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.12));
  box-shadow: inset calc(2px * var(--dsh-tf-s, 1)) 0 0 var(--dsw-alias-state-warn-primary, #e8a838);
}
.dsh-tf-line {
  display: flex;
  align-items: center;
  gap: calc(6px * var(--dsh-tf-s, 1));
  min-width: 0;
}
.dsh-tf-title {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.dsh-tf-detail {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
  color: var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95));
  font-size: calc(11.5px * var(--dsh-tf-s, 1));
}
.dsh-tf-badge {
  flex: 0 0 auto;
  padding: 0 calc(5px * var(--dsh-tf-s, 1));
  border-radius: calc(4px * var(--dsh-tf-s, 1));
  background: var(--dsw-alias-state-warn-primary, #e8a838);
  color: #1b1b1f;
  font-size: calc(10.5px * var(--dsh-tf-s, 1));
  font-weight: 600;
  line-height: 1.6;
}
.dsh-tf-tag {
  flex: 0 0 auto;
  padding: 0 calc(4px * var(--dsh-tf-s, 1));
  border-radius: calc(4px * var(--dsh-tf-s, 1));
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.16));
  color: var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95));
  font-size: calc(10px * var(--dsh-tf-s, 1));
}
.dsh-tf-dot {
  flex: 0 0 auto;
  width: calc(7px * var(--dsh-tf-s, 1));
  height: calc(7px * var(--dsh-tf-s, 1));
  border-radius: 50%;
  background: var(--dsw-alias-state-success-primary, #3ecf8e);
  animation: dsh-tf-pulse 1.6s ease-in-out infinite;
}
.dsh-tf-dot[data-tone='warn'] {
  background: var(--dsw-alias-state-warn-primary, #e8a838);
  animation-duration: 1s;
}
.dsh-tf-dot[data-tone='idle'] {
  background: var(--dsw-alias-state-idle-primary, #8b8b95);
  animation: none;
}
@keyframes dsh-tf-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
.dsh-tf-empty {
  padding: calc(10px * var(--dsh-tf-s, 1));
  color: var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95));
  text-align: center;
  font-size: calc(11.5px * var(--dsh-tf-s, 1));
}
.dsh-tf-more {
  padding: calc(2px * var(--dsh-tf-s, 1)) calc(8px * var(--dsh-tf-s, 1)) calc(4px * var(--dsh-tf-s, 1));
  color: var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95));
  font-size: calc(11px * var(--dsh-tf-s, 1));
}
.dsh-tf-settings {
  display: flex;
  flex-direction: column;
  gap: calc(8px * var(--dsh-tf-s, 1));
  margin: calc(2px * var(--dsh-tf-s, 1));
  padding: calc(9px * var(--dsh-tf-s, 1));
  border: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.28));
  border-radius: calc(9px * var(--dsh-tf-s, 1));
  background: var(--dsw-alias-bg-layer-1, rgba(128, 128, 128, 0.1));
}
.dsh-tf-settings-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: calc(6px * var(--dsh-tf-s, 1));
}
.dsh-tf-settings-title { font-weight: 600; }
.dsh-tf-setting-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: calc(6px * var(--dsh-tf-s, 1));
}
.dsh-tf-setting-label { color: var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95)); }
.dsh-tf-setting-value { font-variant-numeric: tabular-nums; }
.dsh-tf-range {
  display: block;
  width: 100%;
  margin: calc(5px * var(--dsh-tf-s, 1)) 0 0;
  accent-color: var(--dsw-alias-brand-primary, #5b7cfa);
  cursor: pointer;
}
.dsh-tf-settings-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: calc(8px * var(--dsh-tf-s, 1));
}
.dsh-tf-reset {
  padding: calc(3px * var(--dsh-tf-s, 1)) calc(9px * var(--dsh-tf-s, 1));
  border: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.28));
  border-radius: calc(6px * var(--dsh-tf-s, 1));
  background: transparent;
  color: var(--dsw-alias-label-primary, #eaeaea);
  font: inherit;
  cursor: pointer;
}
.dsh-tf-reset:hover { background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.16)); }
.dsh-tf-reset:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #5b7cfa);
  outline-offset: 1px;
}
.dsh-tf-hint {
  color: var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95));
  font-size: calc(10.5px * var(--dsh-tf-s, 1));
  text-align: right;
}
`

    function clamp(value, low, high) {
      return Math.min(high, Math.max(low, value))
    }

    function readPrefs() {
      try {
        const raw = window.localStorage.getItem(STORAGE_KEY)
        if (!raw) return {}
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object') return {}
        const prefs = {}
        if (typeof parsed.scale === 'number' && Number.isFinite(parsed.scale)) {
          prefs.scale = clamp(parsed.scale, MIN_SCALE, MAX_SCALE)
        }
        if (parsed.pos !== null && typeof parsed.pos === 'object'
          && typeof parsed.pos.x === 'number' && Number.isFinite(parsed.pos.x)
          && typeof parsed.pos.y === 'number' && Number.isFinite(parsed.pos.y)) {
          prefs.pos = { x: parsed.pos.x, y: parsed.pos.y }
        }
        if (typeof parsed.collapsed === 'boolean') prefs.collapsed = parsed.collapsed
        if (parsed.moved === true) prefs.moved = true
        return prefs
      } catch (error) {
        return {}
      }
    }

    function writePrefs(prefs) {
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs))
      } catch (error) {
        /* A full or blocked storage area only costs remembered geometry. */
      }
    }

    function clampPosition(pos, scale) {
      const width = BASE_WIDTH * scale
      const maxX = Math.max(MARGIN, window.innerWidth - width - MARGIN)
      const maxY = Math.max(MARGIN, window.innerHeight - 140)
      return { x: clamp(pos.x, MARGIN, maxX), y: clamp(pos.y, MARGIN, maxY) }
    }

    function glyph(children) {
      return h('svg', {
        className: 'dsh-tf-icon',
        viewBox: '0 0 16 16',
        'aria-hidden': 'true',
        focusable: 'false',
      }, children)
    }

    function chevronGlyph(expanded) {
      return glyph(h('path', {
        d: expanded ? 'M4 6l4 4 4-4' : 'M4 10l4-4 4 4',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }))
    }

    function settingsGlyph() {
      return glyph([
        h('path', {
          key: 'lines',
          d: 'M2.5 5h2.6M9.4 5h4.1M2.5 11h4.1M10.4 11h3.1',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
        }),
        h('circle', { key: 'knob-a', cx: 7, cy: 5, r: 1.9, fill: 'currentColor' }),
        h('circle', { key: 'knob-b', cx: 8.5, cy: 11, r: 1.9, fill: 'currentColor' }),
      ])
    }

    function closeGlyph() {
      return glyph(h('path', {
        d: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
      }))
    }

    /** Small floating-window glyph for the sidebar footer action. */
    function windowGlyph() {
      return glyph([
        h('rect', {
          key: 'frame',
          x: 2.5,
          y: 3.5,
          width: 11,
          height: 9,
          rx: 2,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.4,
        }),
        h('circle', { key: 'dot', cx: 5.4, cy: 6.3, r: 1, fill: 'currentColor' }),
        h('path', {
          key: 'line',
          d: 'M5.4 9.4h5.2',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.2,
          strokeOpacity: 0.6,
          strokeLinecap: 'round',
        }),
      ])
    }

    const ACTION_CSS = `
.dsh-tf-action {
  display: inline-flex;
  align-items: center;
  justify-content: flex-start;
  gap: 6px;
  width: auto;
  height: 26px;
  padding: 0 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #6b7280);
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
}
.dsh-tf-action[data-compact='true'] {
  justify-content: center;
  width: 26px;
  padding: 0;
}
.dsh-tf-action:hover {
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.16));
  color: var(--dsw-alias-label-primary, #111318);
}
.dsh-tf-action:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #5b7cfa);
  outline-offset: 1px;
}
.dsh-tf-action[data-state='loading'] { opacity: 0.55; }
.dsh-tf-action[data-state='failed'] { color: var(--dsw-alias-state-error-primary, #d9534f); }
.dsh-tf-action .dsh-tf-icon { width: 15px; height: 15px; flex: 0 0 auto; }
.dsh-tf-action-text { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
`

    /**
     * Sidebar footer action: reopens the always-on-top window after it was closed.
     * @param {object} props - slot props plus the injected `openWindow` action.
     */
    function TaskFloatAction(props) {
      const tr = typeof props.t === 'function' ? props.t : (key) => String(key)
      const openWindow = props.openWindow
      const wide = props.wide !== false
      const [busy, setBusy] = React.useState(false)
      const [failed, setFailed] = React.useState(false)
      const onClick = () => {
        if (busy || typeof openWindow !== 'function') return
        setBusy(true)
        setFailed(false)
        Promise.resolve()
          .then(() => openWindow())
          .then(() => { setFailed(false) })
          .catch(() => { setFailed(true) })
          .then(() => { setBusy(false) })
      }
      const label = tr(failed ? 'action.openFailed' : 'action.openWindow')
      const state = busy ? 'loading' : failed ? 'failed' : 'idle'
      return h(React.Fragment, null,
        h('style', { key: 'task-float-action-css' }, ACTION_CSS),
        h('button', {
          key: 'button',
          type: 'button',
          className: 'dsh-tf-action',
          title: label,
          'aria-label': label,
          'aria-busy': busy ? 'true' : 'false',
          'data-state': state,
          'data-compact': wide ? 'false' : 'true',
          onClick,
        }, [
          windowGlyph(),
          wide ? h('span', { key: 'text', className: 'dsh-tf-action-text' }, label) : null,
        ]),
      )
    }

    function relativeTime(updatedAt, tr) {
      const delta = Date.now() - updatedAt
      if (!Number.isFinite(delta) || delta < 0) return undefined
      const seconds = Math.floor(delta / 1000)
      if (seconds < 60) return tr('unit.s', { n: seconds })
      const minutes = Math.floor(seconds / 60)
      if (minutes < 60) return tr('unit.m', { n: minutes })
      return tr('unit.h', { n: Math.floor(minutes / 60) })
    }

    function pendingDetail(interaction, tr, resolveText) {
      if (interaction === null || typeof interaction !== 'object') return tr('pending.other')
      if (interaction.kind === 'approval') {
        const toolName = typeof interaction.toolName === 'string' ? interaction.toolName : ''
        let reason = ''
        if (interaction.displayReason !== null && typeof interaction.displayReason === 'object'
          && typeof resolveText === 'function') {
          try {
            const resolved = resolveText(interaction.displayReason)
            if (typeof resolved === 'string') reason = resolved
          } catch (error) {
            reason = ''
          }
        }
        if (!reason && typeof interaction.reason === 'string') reason = interaction.reason
        const text = [toolName, reason].filter((part) => part !== '').join(' · ')
        return text === '' ? tr('pending.approval') : text
      }
      if (interaction.kind === 'plan-review') return tr('pending.planReview')
      if (interaction.kind === 'question') {
        const first = Array.isArray(interaction.questions) ? interaction.questions[0] : undefined
        const text = first !== null && typeof first === 'object'
          ? (typeof first.question === 'string' ? first.question : first.header)
          : undefined
        return typeof text === 'string' && text !== '' ? text : tr('pending.question')
      }
      return tr('pending.other')
    }

    const SECTION_CSS = `
.dsh-tf-settings { display: flex; flex-direction: column; gap: 10px; padding: 2px 0 6px; }
.dsh-tf-settings-title { margin: 0; font-size: 15px; font-weight: 600; }
.dsh-tf-settings-intro {
  margin: 0;
  color: var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95));
  font-size: 12.5px;
  line-height: 1.6;
}
.dsh-tf-settings-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 0;
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.22));
}
.dsh-tf-settings-label { display: flex; flex-direction: column; gap: 3px; }
.dsh-tf-settings-name { font-size: 13px; }
.dsh-tf-settings-status { color: var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95)); font-size: 11.5px; }
.dsh-tf-settings-note {
  margin: 0;
  color: var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95));
  font-size: 11.5px;
  line-height: 1.6;
}
.dsh-tf-switch {
  position: relative;
  flex: 0 0 auto;
  width: 38px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.35));
  cursor: pointer;
  transition: background 0.15s ease;
}
.dsh-tf-switch[aria-checked='true'] { background: var(--dsw-alias-brand-primary, #5b7cfa); }
.dsh-tf-switch::after {
  content: '';
  position: absolute;
  top: 3px;
  left: 3px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #fff;
  transition: transform 0.15s ease;
}
.dsh-tf-switch[aria-checked='true']::after { transform: translateX(16px); }
.dsh-tf-switch:disabled { opacity: 0.55; cursor: default; }
.dsh-tf-switch:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary, #5b7cfa); outline-offset: 2px; }
`

    /**
     * DSH settings page body for this plugin: the auto-start preference, next to
     * every other native settings section.
     * @param {object} props - section props plus the injected load/save actions.
     */
    function TaskFloatSettingsSection(props) {
      const tr = typeof props.t === 'function' ? props.t : (key) => String(key)
      const [phase, setPhase] = React.useState('loading')
      const [autoStart, setAutoStart] = React.useState(undefined)

      React.useEffect(() => {
        let cancelled = false
        Promise.resolve()
          .then(() => (typeof props.loadAutoStart === 'function' ? props.loadAutoStart() : false))
          .then((value) => {
            if (cancelled) return
            setAutoStart(value === true)
            setPhase('ready')
          })
          .catch(() => {
            if (!cancelled) setPhase('error')
          })
        return () => { cancelled = true }
      }, [])

      const busy = phase === 'loading' || phase === 'saving'
      const toggle = () => {
        if (busy) return
        const next = autoStart !== true
        setPhase('saving')
        Promise.resolve()
          .then(() => (typeof props.setAutoStart === 'function'
            ? props.setAutoStart(next)
            : Promise.reject(new Error('unavailable'))))
          .then((value) => {
            setAutoStart(value === true)
            setPhase('ready')
          })
          .catch(() => setPhase('error'))
      }
      const status = phase === 'loading'
        ? tr('config.loading')
        : phase === 'saving'
          ? tr('config.saving')
          : phase === 'error'
            ? tr('config.saveFailed')
            : autoStart === true ? tr('config.on') : tr('config.off')

      return h(React.Fragment, null,
        h('style', { key: 'task-float-settings-css' }, SECTION_CSS),
        h('section', {
          key: 'section',
          className: 'dsh-tf-settings',
          'aria-label': tr('config.title'),
        }, [
          h('h2', { key: 'title', className: 'dsh-tf-settings-title' }, tr('config.title')),
          h('p', { key: 'intro', className: 'dsh-tf-settings-intro' }, tr('config.sectionIntro')),
          h('div', { key: 'row', className: 'dsh-tf-settings-row' }, [
            h('span', { key: 'label', className: 'dsh-tf-settings-label' }, [
              h('span', { key: 'name', className: 'dsh-tf-settings-name' }, tr('config.autoStart')),
              h('span', { key: 'status', className: 'dsh-tf-settings-status' }, status),
            ]),
            h('button', {
              key: 'switch',
              type: 'button',
              className: 'dsh-tf-switch',
              role: 'switch',
              'aria-checked': autoStart === true ? 'true' : 'false',
              'aria-label': tr('config.autoStart'),
              disabled: busy,
              onClick: toggle,
            }),
          ]),
          h('p', { key: 'note', className: 'dsh-tf-settings-note' }, tr('config.floatHint')),
        ]),
      )
    }

    /**
     * Navigation icon of the settings row (the shell draws the row and its state).
     * @param {object} props - `size` in pixels and whether the row is active.
     */
    function TaskFloatSectionIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 16
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        'aria-hidden': 'true',
        focusable: 'false',
      }, [
        h('rect', {
          key: 'frame',
          x: 2.5,
          y: 3.5,
          width: 11,
          height: 9,
          rx: 2,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.4,
        }),
        h('circle', { key: 'dot', cx: 5.4, cy: 6.3, r: 1, fill: 'currentColor' }),
        h('path', {
          key: 'line',
          d: 'M5.4 9.4h5.2',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.2,
          strokeOpacity: 0.6,
          strokeLinecap: 'round',
        }),
      ])
    }
    function TaskFloatPanel(props) {
      const useSessions = props.useSessions
      const useSessionStatus = props.useSessionStatus
      const t = props.t
      const openSession = props.openSession
      const resolveText = props.resolveText
      const tr = typeof t === 'function' ? t : (key) => String(key)
      const useList = typeof useSessions === 'function'
        ? useSessions
        : (selector) => selector(EMPTY_LIST)
      const useStatus = typeof useSessionStatus === 'function'
        ? useSessionStatus
        : (selector) => selector(EMPTY_STATUS)

      const initial = React.useMemo(() => readPrefs(), [])
      const restoredPosition = initial.pos !== undefined && initial.moved === true ? initial.pos : null
      const [scale, setScale] = React.useState(typeof initial.scale === 'number' ? initial.scale : DEFAULT_SCALE)
      const [pos, setPos] = React.useState(restoredPosition)
      const [moved, setMoved] = React.useState(restoredPosition !== null)
      const [collapsed, setCollapsed] = React.useState(initial.collapsed === true)
      const [settingsOpen, setSettingsOpen] = React.useState(false)
      const [dragging, setDragging] = React.useState(false)
      const [, setTick] = React.useState(0)
      const rootRef = React.useRef(null)
      const dragRef = React.useRef(null)

      const summaries = useList((state) => state.byId)
      const statuses = useStatus((snapshot) => snapshot)

      React.useEffect(() => {
        writePrefs({ scale, pos: moved ? pos : null, moved, collapsed })
      }, [scale, pos, moved, collapsed])

      /* Keep relative activity times honest without polling anything durable. */
      React.useEffect(() => {
        const timer = window.setInterval(() => setTick((value) => (value + 1) % 100000), 20000)
        return () => window.clearInterval(timer)
      }, [])

      React.useEffect(() => {
        const reclamp = () => {
          setPos((current) => (current === null ? current : clampPosition(current, scale)))
        }
        reclamp()
        window.addEventListener('resize', reclamp)
        return () => window.removeEventListener('resize', reclamp)
      }, [scale])

      /* First run: place the panel against the real containing box. */
      React.useEffect(() => {
        if (pos !== null) return
        const node = rootRef.current
        const parent = node ? (node.offsetParent !== null ? node.offsetParent : node.parentElement) : undefined
        const rect = parent ? parent.getBoundingClientRect() : undefined
        const available = rect !== undefined && rect.width > 0 ? rect.width : window.innerWidth
        const height = rect !== undefined && rect.height > 0 ? rect.height : window.innerHeight
        setPos({
          x: Math.max(MARGIN, available - BASE_WIDTH * scale - 18),
          y: Math.max(MARGIN, Math.min(DEFAULT_TOP, height / 4)),
        })
      }, [pos, scale])

      React.useEffect(() => {
        if (!dragging) return undefined
        const onMove = (event) => {
          const drag = dragRef.current
          if (drag === null) return
          event.preventDefault()
          setPos(clampPosition({
            x: event.clientX - drag.originX - drag.offsetX,
            y: event.clientY - drag.originY - drag.offsetY,
          }, scale))
        }
        const onEnd = () => {
          dragRef.current = null
          setDragging(false)
        }
        window.addEventListener('pointermove', onMove, { passive: false })
        window.addEventListener('pointerup', onEnd)
        window.addEventListener('pointercancel', onEnd)
        return () => {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onEnd)
          window.removeEventListener('pointercancel', onEnd)
        }
      }, [dragging, scale])

      const catalog = summaries !== null && typeof summaries === 'object' ? summaries : {}
      const pendingRows = []
      const runningRows = []
      const seen = new Set()
      if (statuses !== null && typeof statuses === 'object' && typeof statuses.forEach === 'function') {
        statuses.forEach((status, sessionId) => {
          if (status === null || typeof status !== 'object') return
          seen.add(sessionId)
          const summary = catalog[sessionId]
          const title = (summary && typeof summary.displayTitle === 'string' && summary.displayTitle !== '')
            ? summary.displayTitle
            : (summary && typeof summary.title === 'string' && summary.title !== '' ? summary.title : String(sessionId))
          const updatedAt = summary && typeof summary.updatedAt === 'number' ? summary.updatedAt : 0
          if (status.pendingInteraction !== undefined && status.pendingInteraction !== null) {
            pendingRows.push({ sessionId, title, interaction: status.pendingInteraction })
          } else if (status.running === true) {
            runningRows.push({
              sessionId,
              title,
              updatedAt,
              isSubagent: Boolean(summary && summary.origin === 'subagent'),
            })
          }
        })
      }
      /* The catalog carries the Host running flag too; trust it for rows the status map missed. */
      for (const sessionId of Object.keys(catalog)) {
        if (seen.has(sessionId)) continue
        const summary = catalog[sessionId]
        if (!summary || summary.running !== true) continue
        runningRows.push({
          sessionId,
          title: typeof summary.displayTitle === 'string' && summary.displayTitle !== ''
            ? summary.displayTitle
            : String(sessionId),
          updatedAt: typeof summary.updatedAt === 'number' ? summary.updatedAt : 0,
          isSubagent: summary.origin === 'subagent',
        })
      }
      pendingRows.sort((left, right) => left.title.localeCompare(right.title))
      runningRows.sort((left, right) => (right.updatedAt - left.updatedAt) || left.title.localeCompare(right.title))

      const pendingCount = pendingRows.length
      const runningCount = runningRows.length

      /* Fallback surface only. When the always-on-top Windows sidecar is healthy
       * it claims every approval, so nothing pending ever reaches the browser and
       * this panel stays out of the way. A pending interaction here means the
       * sidecar is absent or unhealthy, which is exactly when the in-page panel
       * should appear next to the normal approval prompt. */
      if (pendingCount === 0) return null

      const tone = pendingCount > 0 ? 'warn' : runningCount > 0 ? 'success' : 'idle'
      const metaText = pendingCount > 0 && runningCount > 0
        ? tr('meta.both', { pending: pendingCount, running: runningCount })
        : pendingCount > 0
          ? tr('meta.pending', { count: pendingCount })
          : runningCount > 0 ? tr('meta.run', { count: runningCount }) : tr('meta.idle')

      const open = (sessionId) => {
        if (typeof openSession !== 'function') return
        try {
          openSession(sessionId)
        } catch (error) {
          console.error('task-float: opening the session failed', error)
        }
      }

      const onHeaderPointerDown = (event) => {
        if (event.button !== 0) return
        const target = event.target
        if (target !== null && typeof target === 'object' && typeof target.closest === 'function'
          && target.closest('button') !== null) return
        const node = rootRef.current
        if (!node) return
        const rect = node.getBoundingClientRect()
        const parent = node.offsetParent !== null ? node.offsetParent : node.parentElement
        const origin = parent ? parent.getBoundingClientRect() : { left: 0, top: 0 }
        dragRef.current = {
          originX: origin.left,
          originY: origin.top,
          offsetX: event.clientX - rect.left,
          offsetY: event.clientY - rect.top,
        }
        setPos({ x: rect.left - origin.left, y: rect.top - origin.top })
        setMoved(true)
        setDragging(true)
        event.preventDefault()
      }

      const onKeyDown = (event) => {
        if (event.key !== 'Escape' || !settingsOpen) return
        event.stopPropagation()
        setSettingsOpen(false)
      }

      const settingsPanel = settingsOpen
        ? h('div', {
          key: 'settings',
          className: 'dsh-tf-settings',
          role: 'group',
          'aria-label': tr('settings.title'),
        }, [
          h('div', { key: 'head', className: 'dsh-tf-settings-head' }, [
            h('span', { key: 'label', className: 'dsh-tf-settings-title' }, tr('settings.title')),
            h('button', {
              key: 'close',
              type: 'button',
              className: 'dsh-tf-btn',
              'aria-label': tr('action.closeSettings'),
              title: tr('action.closeSettings'),
              onClick: () => setSettingsOpen(false),
            }, closeGlyph()),
          ]),
          h('div', { key: 'scale', className: 'dsh-tf-setting' }, [
            h('div', { key: 'head', className: 'dsh-tf-setting-head' }, [
              h('span', { key: 'label', className: 'dsh-tf-setting-label' }, tr('settings.scale')),
              h('span', { key: 'value', className: 'dsh-tf-setting-value' }, Math.round(scale * 100) + '%'),
            ]),
            h('input', {
              key: 'range',
              className: 'dsh-tf-range',
              type: 'range',
              min: MIN_SCALE,
              max: MAX_SCALE,
              step: SCALE_STEP,
              value: scale,
              'aria-label': tr('settings.scale'),
              onChange: (event) => setScale(clamp(Number(event.target.value), MIN_SCALE, MAX_SCALE)),
            }),
          ]),
          h('div', { key: 'foot', className: 'dsh-tf-settings-foot' }, [
            h('button', {
              key: 'reset',
              type: 'button',
              className: 'dsh-tf-reset',
              onClick: () => setScale(DEFAULT_SCALE),
            }, tr('settings.reset')),
            h('span', { key: 'hint', className: 'dsh-tf-hint' }, tr('settings.hint')),
          ]),
        ])
        : null

      const bodyChildren = []
      if (settingsPanel !== null) bodyChildren.push(settingsPanel)
      for (const row of pendingRows) {
        bodyChildren.push(h('button', {
          key: 'pending:' + String(row.sessionId),
          type: 'button',
          className: 'dsh-tf-row dsh-tf-pending',
          title: tr('row.open'),
          onClick: () => open(row.sessionId),
        }, [
          h('span', { key: 'line', className: 'dsh-tf-line' }, [
            h('span', { key: 'badge', className: 'dsh-tf-badge' }, tr('pending.heading')),
            h('span', { key: 'title', className: 'dsh-tf-title' }, row.title),
          ]),
          h('span', { key: 'detail', className: 'dsh-tf-detail' }, pendingDetail(row.interaction, tr, resolveText)),
        ]))
      }
      for (const row of runningRows.slice(0, MAX_RUNNING_ROWS)) {
        const lastActivity = row.updatedAt > 0 ? relativeTime(row.updatedAt, tr) : undefined
        bodyChildren.push(h('button', {
          key: 'running:' + String(row.sessionId),
          type: 'button',
          className: 'dsh-tf-row',
          title: tr('row.open'),
          onClick: () => open(row.sessionId),
        }, [
          h('span', { key: 'line', className: 'dsh-tf-line' }, [
            h('span', { key: 'dot', className: 'dsh-tf-dot', 'aria-hidden': 'true' }),
            h('span', { key: 'title', className: 'dsh-tf-title' }, row.title),
            row.isSubagent ? h('span', { key: 'tag', className: 'dsh-tf-tag' }, tr('row.subagent')) : null,
          ]),
          lastActivity === undefined ? null : h('span', { key: 'detail', className: 'dsh-tf-detail' },
            tr('row.updated', { time: lastActivity })),
        ]))
      }
      if (runningCount > MAX_RUNNING_ROWS) {
        bodyChildren.push(h('div', { key: 'more', className: 'dsh-tf-more' },
          tr('row.more', { count: runningCount - MAX_RUNNING_ROWS })))
      }
      if (pendingCount === 0 && runningCount === 0) {
        bodyChildren.push(h('div', { key: 'empty', className: 'dsh-tf-empty' }, tr('empty.title')))
      }

      const rootStyle = pos === null
        ? { left: '18px', top: '24px', visibility: 'hidden' }
        : { left: pos.x + 'px', top: pos.y + 'px' }
      rootStyle['--dsh-tf-s'] = String(scale)

      return h(React.Fragment, null,
        h('style', { key: 'task-float-css' }, CSS),
        h('div', {
          key: 'task-float-root',
          ref: rootRef,
          className: 'dsh-tf-root',
          style: rootStyle,
          tabIndex: -1,
          role: 'region',
          'aria-label': tr('title'),
          'data-collapsed': collapsed ? 'true' : 'false',
          'data-dragging': dragging ? 'true' : 'false',
          onKeyDown,
        }, [
          h('div', { key: 'header', className: 'dsh-tf-header', onPointerDown: onHeaderPointerDown }, [
            h('span', { key: 'dot', className: 'dsh-tf-dot', 'data-tone': tone, 'aria-hidden': 'true' }),
            h('span', { key: 'heading', className: 'dsh-tf-heading' }, [
              h('span', { key: 'name', className: 'dsh-tf-name' }, tr('title')),
              h('span', { key: 'meta', className: 'dsh-tf-meta' }, metaText),
            ]),
            h('span', { key: 'actions', className: 'dsh-tf-actions' }, [
              h('button', {
                key: 'collapse',
                type: 'button',
                className: 'dsh-tf-btn',
                'aria-label': collapsed ? tr('action.expand') : tr('action.collapse'),
                title: collapsed ? tr('action.expand') : tr('action.collapse'),
                onClick: () => setCollapsed((value) => !value),
              }, chevronGlyph(!collapsed)),
              h('button', {
                key: 'settings',
                type: 'button',
                className: 'dsh-tf-btn',
                'aria-label': tr('action.settings'),
                'aria-expanded': settingsOpen ? 'true' : 'false',
                title: tr('action.settings'),
                onClick: () => {
                  setSettingsOpen((value) => !value)
                  setCollapsed(false)
                },
              }, settingsGlyph()),
            ]),
          ]),
          collapsed ? null : h('div', { key: 'body', className: 'dsh-tf-body' }, bodyChildren),
        ]),
      )
    }

    return {
      inject: ['slots', 'locale', 'uiWorkspace', 'sessions', 'remote', 'remote.commands'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, 'zh', zh), 'task-float: Chinese copy')
        ctx.effect(() => ctx.locale.register(NS, 'en', en), 'task-float: English copy')

        const resolveText = (reason) => {
          try {
            return ctx.locale.resolveText(reason)
          } catch (error) {
            return undefined
          }
        }
        const openSession = (sessionId) => {
          ctx.uiWorkspace.openSession(sessionId)
        }
        /* Stable face: the renderer reads props through this one object. */
        const injected = { openSession, resolveText }

        /* The window is a Host process; a client-callable session command is the
         * documented way for UI to ask the Host to act. */
        const activeSessionId = () => {
          try {
            const state = ctx.sessions.list.getSnapshot()
            const rows = Object.values(state?.byId ?? {})
            const main = rows.find((row) => (row?.retainedBy?.mainView ?? 0) > 0)
            if (main !== undefined) return main.id
            return state?.ids?.[0]
          } catch (error) {
            return undefined
          }
        }
        const openWindow = async () => {
          const sessionId = activeSessionId()
          if (sessionId === undefined) throw new Error('task-float: no active session')
          const result = await ctx.remote.commands.execute(sessionId, '/taskfloat open', [])
          if (result === undefined || result.ok !== true) {
            throw new Error('task-float: /taskfloat open was refused')
          }
          return result
        }
        const runCommand = async (line) => {
          const sessionId = activeSessionId()
          if (sessionId === undefined) throw new Error('task-float: no active session')
          const result = await ctx.remote.commands.execute(sessionId, line, [])
          if (result === undefined || result.ok !== true) throw new Error('task-float: command refused')
          return result.value?.result
        }
        /* The Host answers `autostart=on|off`; anything else means it did not run. */
        const readAutoStart = (result) => {
          const match = /autostart=(on|off)/.exec(String(result?.text ?? ''))
          if (match === null) throw new Error('task-float: unexpected auto-start answer')
          return match[1] === 'on'
        }
        const loadAutoStart = async () => readAutoStart(await runCommand('/taskfloat config'))
        const saveAutoStart = async (enabled) =>
          readAutoStart(await runCommand('/taskfloat autostart ' + (enabled ? 'on' : 'off')))
        const actionInjected = { openWindow }

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'task-float.panel',
          order: 60,
          locale: NS,
          inject: () => injected,
        }, TaskFloatPanel))

        /* Native settings page: the shell owns navigation, the row and its icon. */
        const t = ctx.locale.bind(NS)
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'task-float',
          order: 40,
          label: () => t('config.nav'),
          locale: NS,
          inject: () => ({ loadAutoStart, setAutoStart: saveAutoStart }),
        }, TaskFloatSettingsSection))

        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: 'task-float',
        }, TaskFloatSectionIcon))

        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'task-float.open',
          order: 60,
          locale: NS,
          inject: () => actionInjected,
        }, TaskFloatAction))
      },
    }
  },
})
