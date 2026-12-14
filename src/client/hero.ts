import {
  CHATBI_ROLES,
  DEFAULT_CHATBI_ROLE,
  findChatbiRole,
  resolveChatbiRole,
} from '../roles'

const QUESTIONS = [
  '查询最近1小时的服务列表和健康状态',
  '查询核心服务的上下游调用拓扑',
  '查询各服务最近1小时的请求量趋势',
  '查询各服务最近1小时的异常量趋势',
  '分析最近30分钟响应时间最高的服务',
  '查询服务器CPU、内存和磁盘使用趋势',
  '检查JVM堆内存、GC和线程指标',
  '生成当前系统健康巡检HTML报告',
]

const GREETINGS = [
  '\u55e8\uff01\u4eca\u5929\u60f3\u804a\u4e9b\u4ec0\u4e48\uff1f',
  '\u60a8\u597d\uff0c\u6709\u4ec0\u4e48\u53ef\u4ee5\u5e2e\u60a8\uff1f',
  '\u4eca\u5929\u60f3\u4ece\u54ea\u9879\u6570\u636e\u5f00\u59cb\uff1f',
  '\u9700\u8981\u6211\u5e2e\u60a8\u5de1\u68c0\u54ea\u4e2a\u670d\u52a1\uff1f',
  '\u60f3\u5148\u770b\u770b\u6307\u6807\u3001\u65e5\u5fd7\u8fd8\u662f\u94fe\u8def\uff1f',
  '\u9047\u5230\u4ec0\u4e48\u8fd0\u884c\u95ee\u9898\u4e86\uff1f',
  '\u4eca\u5929\u60f3\u5206\u6790\u54ea\u4e2a\u670d\u52a1\uff1f',
  '\u51c6\u5907\u597d\u4e86\uff0c\u4e00\u8d77\u5b9a\u4f4d\u95ee\u9898\u5427\uff01',
]

function randomGreeting(except?: string): string {
  const candidates = GREETINGS.filter(item => item !== except)
  return candidates[Math.floor(Math.random() * candidates.length)] ?? GREETINGS[0]!
}

const CAPABILITIES = [
  ['1', '看得见', '自然语言问系统'],
  ['2', '会巡检', '服务巡检与报告'],
  ['3', '会诊断', '指标日志链路分析'],
  ['4', '会定位', '关联根因分析'],
  ['5', '会报告', '生成可视化报告'],
  ['6', '会预测', '容量与趋势研判'],
  ['7', '会答疑', 'DataBuff产品答疑'],
] as const

const ROLE_PROFILES = CHATBI_ROLES

/** Role currently selected by the hero role bar. */
let selectedRole: string = DEFAULT_CHATBI_ROLE
/** True once the user picks a role; the server default never overrides it. */
let rolePickedByUser = false
/** Role declared by the auth status endpoint, applied until the user picks. */
let serverDefaultRole: string | undefined
/**
 * Role restored from the current session's persisted binding.
 *
 * Once set it outranks every other default: a session is created with one role
 * and must keep showing it across reloads and node switches, regardless of a
 * later auth-status report.
 */
let sessionRole: string | undefined

/** Read the role the composer should report to the host on the next send. */
export function getSelectedRole(): string {
  return selectedRole
}

/** Drop the previous session's binding when entering a different session. */
export function clearSessionRole(): void {
  sessionRole = undefined
}

/**
 * Apply the role bound to the session being entered.
 *
 * Called once when a ChatBI session becomes active. The picker is already
 * locked in that phase, so this only updates the read-only badge; it never
 * reopens switching.
 *
 * It must not set {@link rolePickedByUser}: a read-back of the *previous*
 * session's role happens on page load, while the page is usually still on the
 * hero phase (a brand-new conversation). Treating that read-back as a manual
 * pick would freeze the picker on a stale role and hide the default role the
 * auth status endpoint declares.
 */
export function applySessionRole(value: unknown): boolean {
  const role = findChatbiRole(value)
  if (!role) return false
  sessionRole = role.key
  selectedRole = role.key
  syncRoleBars()
  return true
}

/** True while the given root is the empty hero page (no conversation yet). */
function isHeroPhase(root: Element | undefined): boolean {
  const phase = root?.getAttribute('data-phase')
    ?? root?.closest('[data-phase]')?.getAttribute('data-phase')
  return phase === 'hero'
}

/**
 * Role in force for one hero root.
 *
 * Order: an active conversation keeps its bound role; on the hero page a
 * manual pick wins, then the role the auth status endpoint declares, then
 * whatever the bar already shows (the built-in default). The previous
 * session's role never applies to a brand-new conversation, so opening the
 * app always shows the server-declared default role.
 */
function roleFor(root: Element | undefined): string {
  if (!isHeroPhase(root) && sessionRole) return sessionRole
  if (rolePickedByUser) return selectedRole
  if (serverDefaultRole) return serverDefaultRole
  return selectedRole
}

/** Reflect the active role on every mounted role picker. */
function syncRoleBars(): void {
  for (const root of document.querySelectorAll('[data-phase]')) {
    if (!root.querySelector('[data-composer-seat]')) continue
    root.setAttribute('data-databuff-role', roleFor(root))
  }
  for (const picker of document.querySelectorAll<HTMLElement>('[data-databuff-roles]')) {
    // Each picker follows its own phase: a hero bar shows the default role
    // while an active conversation keeps the role it was created with.
    const current = roleFor(picker.closest('[data-phase]') ?? undefined)
    const active = resolveChatbiRole(current)
    const locked = picker.dataset.roleLocked === 'true'
    const trigger = picker.querySelector<HTMLElement>('[data-databuff-role-trigger]')
    if (trigger) {
      const expanded = trigger.getAttribute('aria-expanded') === 'true'
      const chevron = locked ? '' : `<i>${roleChevron(expanded ? 'up' : 'down')}</i>`
      trigger.innerHTML = `<span>${active.icon}</span><b>${active.label}</b>${chevron}`
      trigger.setAttribute('aria-label', `\u5f53\u524d\u89d2\u8272\uff1a${active.label}`)
    }
    for (const item of picker.querySelectorAll<HTMLButtonElement>('[data-role]')) {
      item.setAttribute('aria-checked', String(item.dataset.role === current))
    }
  }
}

/**
 * True when the page is (or is about to render) the empty hero page rather
 * than an existing conversation.
 */
function heroMounted(): boolean {
  if (document.querySelector('[data-phase="hero"]')) return true
  return !document.querySelector('[data-phase="active"]')
}

/**
 * Adopt the role declared by `webapi/api/v1/dsh/auth/status` as the default.
 *
 * Returns false when the value names no known role, which leaves the existing
 * default in place. A role the user picked by hand always wins, so a late or
 * repeated report can never change the selection out from under them. Inside
 * an existing conversation only the recorded default is updated, because that
 * conversation keeps the role it was created with.
 */
export function applyServerDefaultRole(value: unknown): boolean {
  const role = findChatbiRole(value)
  if (!role) return false
  serverDefaultRole = role.key
  if (rolePickedByUser) return true
  if (!heroMounted()) return true
  selectedRole = role.key
  syncRoleBars()
  return true
}

function setComposerText(root: Element, text: string): void {
  const input = root.querySelector('[data-composer-input="true"], textarea')
  if (input instanceof HTMLTextAreaElement) {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    setter?.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
    input.focus()
    return
  }
  if (input instanceof HTMLElement && input.isContentEditable) {
    input.focus()
    document.execCommand('selectAll', false)
    document.execCommand('insertText', false, text)
  }
}

function renderQuestions(panel: HTMLElement, offset: number): void {
  const list = panel.querySelector('[data-databuff-questions]')
  if (!(list instanceof HTMLElement)) return
  list.replaceChildren(...Array.from({ length: 4 }, (_, index) => {
    const question = QUESTIONS[(offset + index) % QUESTIONS.length]!
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'databuff-question'
    button.dataset.question = question
    const badge = document.createElement('span')
    badge.textContent = String(index + 1)
    const label = document.createElement('b')
    label.textContent = question
    const arrow = document.createElement('i')
    arrow.textContent = '›'
    button.append(badge, label, arrow)
    return button
  }))
}

/** Closes whichever picker menu is open, so opening another never stacks menus. */
let closeOpenMenu: (() => void) | undefined

/** Close any open role menu; used by unmount as well as by the menu itself. */
export function closeRoleMenu(): void {
  closeOpenMenu?.()
}

/**
 * Labels of the workspace-permission control the picker should follow.
 *
 * The host renders it in the composer's left group; matching its text keeps the
 * picker beside it regardless of which element type or aria wiring it uses.
 */
const TOOLBAR_ANCHOR_LABELS = ['工作区内修改', 'Workspace']

/** Element shapes the host uses for composer toolbar controls. */
const CONTROL_SELECTOR = 'button,[role="button"],[role="combobox"],[role="menuitem"],[aria-haspopup]'

/**
 * Host slot wrapping the workspace-permission control (访问模式 / 工作区内修改).
 *
 * The host renders it as `<div data-slot="conversation.input.permission">`
 * inside the composer's mode group, next to the plan slot, and positions its
 * own menu through the `anchor-name` on the trigger wrapper inside. Anchoring on
 * the slot keeps the picker a sibling of the control rather than a descendant of
 * that wrapper.
 */
const TOOLBAR_ANCHOR_SLOT = '[data-slot="conversation.input.permission"]'

/** True when the element is rendered and not hidden by the hero styles. */
function isVisible(element: HTMLElement): boolean {
  const style = window.getComputedStyle(element)
  if (style.display === 'none' || style.visibility === 'hidden') return false
  return element.offsetParent !== null || style.position === 'fixed'
}

/** True when `element` carries text beyond the anchor labels (icons aside). */
function hasForeignText(element: HTMLElement): boolean {
  let text = element.textContent ?? ''
  for (const label of TOOLBAR_ANCHOR_LABELS) text = text.split(label).join(' ')
  return /[\p{L}\p{N}]/u.test(text)
}

/**
 * Toolbar control the role picker follows.
 *
 * The composer mixes icon-only buttons, labelled controls and controls that are
 * plain elements rather than `button[aria-haspopup="menu"]`, so the anchor is
 * resolved by label first: the deepest visible element carrying the workspace
 * label is the control itself, its ancestors merely contain it. Without a label
 * match the picker falls back to the first visible control carrying text.
 * Anchoring on `aria-haspopup` alone lands on the model selector on the right.
 */
function findToolbarAnchor(seat: Element): HTMLElement | undefined {
  const depth = (element: HTMLElement): number => {
    let level = 0
    for (let node = element.parentElement; node && node !== seat; node = node.parentElement) level += 1
    return level
  }
  const labelled = Array.from(seat.querySelectorAll<HTMLElement>('*')).filter(element => (
    !element.closest('[data-databuff-roles]')
    && isVisible(element)
    && TOOLBAR_ANCHOR_LABELS.some(label => element.textContent?.includes(label))
  ))
  if (labelled.length) {
    const deepest = labelled.reduce((current, element) => (
      depth(element) > depth(current) ? element : current
    ))
    // 文字可能包在控件内部的 span 里，回到真正的控件上再插入
    const control = deepest.closest<HTMLElement>(CONTROL_SELECTOR)
    return control && seat.contains(control) ? control : deepest
  }
  return Array.from(seat.querySelectorAll<HTMLElement>(CONTROL_SELECTOR)).find(control => (
    !control.closest('[data-databuff-roles]')
    && Boolean(control.textContent?.trim())
    && isVisible(control)
  ))
}

/**
 * Resolve the element the picker should sit after, and climb wrappers that hold
 * nothing else.
 *
 * The anchor is often an inner span, and the control may be a plain element or
 * sit inside a single-child wrapper, so the target climbs every ancestor that
 * still belongs to that one control: it stops at the toolbar row, recognised by
 * a sibling control, foreign text or a wide child list. Nesting the picker
 * inside the control would make its clicks toggle the control instead. The
 * host's slot is already the right target and must not be climbed past.
 */
function placementTarget(seat: Element, anchor: HTMLElement): HTMLElement {
  let target = anchor
  if (target.matches(TOOLBAR_ANCHOR_SLOT)) return target
  for (let parent = target.parentElement; parent && parent !== seat; parent = target.parentElement) {
    const holdsOtherControl = Array.from(parent.querySelectorAll<HTMLElement>(CONTROL_SELECTOR))
      .some(control => control !== target && !control.contains(target))
    if (holdsOtherControl || parent.childElementCount > 4 || hasForeignText(parent)) break
    target = parent
  }
  return target
}

/**
 * Place the picker right after the workspace-permission control, moving it if
 * the anchor only appears later.
 *
 * The host renders its toolbar after the plugin mounts, so the first sync often
 * has no anchor and the picker ends up in the composer stack. Every subsequent
 * sync re-resolves the anchor and relocates the existing picker; the no-op check
 * keeps that from looping. The composer stack is the last resort so the picker
 * never disappears.
 */
function placeRolePicker(seat: Element, picker: HTMLElement, stack: Element | null): void {
  const slot = seat.querySelector<HTMLElement>(TOOLBAR_ANCHOR_SLOT)
  const anchor = slot ?? findToolbarAnchor(seat)
  if (!anchor) {
    if (stack instanceof HTMLElement && !picker.parentElement) stack.appendChild(picker)
    return
  }
  const target = placementTarget(seat, anchor)
  const parent = target.parentElement
  if (!parent) return
  if (picker.parentElement === parent && picker.previousElementSibling === target) return
  parent.insertBefore(picker, target.nextSibling)
}


/**
 * Put the menu directly above its trigger, falling back below when the viewport
 * top does not leave room. Fixed coordinates keep it out of the composer's
 * overflow clip, and the measured height keeps the gap constant at 6px.
 */
function placeRoleMenu(menu: HTMLElement, trigger: HTMLElement): void {
  const rect = trigger.getBoundingClientRect()
  menu.style.left = `${Math.round(rect.left)}px`
  menu.style.minWidth = `${Math.max(136, Math.round(rect.width))}px`
  const above = rect.top - menu.offsetHeight - 6
  menu.style.top = `${Math.round(above >= 8 ? above : rect.bottom + 6)}px`
}

/**
 * Chevron markup copied from the host's workspace-permission control.
 *
 * Both icons come from the DSH sprite already loaded on the page, so the picker
 * uses the exact same 14px outline glyph and colour as 工作区内修改.
 */
function roleChevron(direction: 'up' | 'down'): string {
  const icon = `dsw-icon-chevron-${direction}-outline-regular`
  return `<svg width="14" height="14" data-icon="${icon}" aria-hidden="true"><use href="#${icon}"></use></svg>`
}

/** Point the trigger chevron at the side the menu opens from. */
function setRoleChevron(trigger: HTMLElement, expanded: boolean): void {
  const chevron = trigger.querySelector('i')
  if (chevron) chevron.innerHTML = roleChevron(expanded ? 'up' : 'down')
}

/**
 * Switch a mounted picker between the editable hero control and the session
 * badge. Session mode keeps the chosen role visible but drops the chevron and
 * all menu wiring, so the role of an in-flight conversation cannot change.
 */
function setRolePickerLocked(picker: HTMLElement, locked: boolean): void {
  if ((picker.dataset.roleLocked === 'true') === locked) return
  picker.dataset.roleLocked = String(locked)
  const trigger = picker.querySelector<HTMLElement>('[data-databuff-role-trigger]')
  if (locked) {
    closeRoleMenu()
    if (trigger) {
      trigger.removeAttribute('aria-haspopup')
      trigger.removeAttribute('aria-expanded')
      trigger.setAttribute('aria-disabled', 'true')
    }
  } else if (trigger) {
    trigger.setAttribute('aria-haspopup', 'menu')
    trigger.setAttribute('aria-expanded', 'false')
    trigger.removeAttribute('aria-disabled')
  }
  syncRoleBars()
}

/**
 * Role picker rendered as a composer toolbar control: a trigger showing the
 * active role plus a menu listing every role. The menu is positioned with fixed
 * coordinates so the composer's own overflow cannot clip it. In session mode
 * the same control is rendered read-only (no chevron, no menu).
 */
function createRolePicker(root: Element, locked: boolean): HTMLElement {
  const picker = document.createElement('div')
  picker.className = 'databuff-role-picker'
  picker.dataset.databuffRoles = ''
  picker.dataset.roleLocked = String(locked)

  const selected = roleFor(root)
  selectedRole = selected
  root.setAttribute('data-databuff-role', selected)
  const active = resolveChatbiRole(selected)

  const trigger = document.createElement('button')
  trigger.type = 'button'
  trigger.className = 'databuff-role-trigger'
  trigger.dataset.databuffRoleTrigger = ''
  if (locked) {
    trigger.setAttribute('aria-disabled', 'true')
  } else {
    trigger.setAttribute('aria-haspopup', 'menu')
    trigger.setAttribute('aria-expanded', 'false')
  }
  trigger.setAttribute('aria-label', `\u5f53\u524d\u89d2\u8272\uff1a${active.label}`)
  trigger.innerHTML = `<span>${active.icon}</span><b>${active.label}</b>${locked ? '' : `<i>${roleChevron('down')}</i>`}`

  const menu = document.createElement('div')
  menu.className = 'databuff-role-menu'
  menu.setAttribute('role', 'menu')
  menu.hidden = true
  for (const role of ROLE_PROFILES) {
    const item = document.createElement('button')
    item.type = 'button'
    item.dataset.role = role.key
    item.dataset.skill = role.skill
    item.setAttribute('role', 'menuitemradio')
    item.setAttribute('aria-checked', String(role.key === selected))
    item.innerHTML = `<span>${role.icon}</span>${role.label}`
    menu.appendChild(item)
  }

  const onOutside = (event: Event) => {
    if (event.target instanceof Node && picker.contains(event.target)) return
    close()
  }
  const onKey = (event: Event) => {
    if (event instanceof KeyboardEvent && event.key === 'Escape') close()
  }
  function close(): void {
    if (menu.hidden) return
    menu.hidden = true
    trigger.setAttribute('aria-expanded', 'false')
    setRoleChevron(trigger, false)
    document.removeEventListener('mousedown', onOutside, true)
    document.removeEventListener('keydown', onKey, true)
    window.removeEventListener('scroll', close, true)
    window.removeEventListener('resize', close)
    if (closeOpenMenu === close) closeOpenMenu = undefined
  }
  function open(): void {
    closeOpenMenu?.()
    menu.hidden = false
    trigger.setAttribute('aria-expanded', 'true')
    setRoleChevron(trigger, true)
    placeRoleMenu(menu, trigger)
    document.addEventListener('mousedown', onOutside, true)
    document.addEventListener('keydown', onKey, true)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    closeOpenMenu = close
  }

  trigger.addEventListener('click', () => {
    if (picker.dataset.roleLocked === 'true') return
    if (menu.hidden) open()
    else close()
  })
  menu.addEventListener('click', (event) => {
    const item = event.target instanceof Element
      ? event.target.closest<HTMLButtonElement>('[data-role]')
      : null
    const role = item?.dataset.role
    if (!role) return
    rolePickedByUser = true
    selectedRole = resolveChatbiRole(role).key
    syncRoleBars()
    close()
  })

  picker.append(trigger, menu)
  return picker
}

function createPanel(root: Element): HTMLElement {
  const panel = document.createElement('section')
  panel.className = 'databuff-hero'
  panel.dataset.databuffHero = ''

  const title = document.createElement('div')
  title.className = 'databuff-capability-title'
  title.textContent = 'DataBuff · ChatBI 智能可观测'

  const flow = document.createElement('div')
  flow.className = 'databuff-capability-flow'
  for (const [number, name, description] of CAPABILITIES) {
    const card = document.createElement('div')
    card.className = 'databuff-capability-card'
    card.innerHTML = `<span>${number}</span><strong>${name}</strong><small>${description}</small>`
    flow.appendChild(card)
  }

  const orb = document.createElement('div')
  orb.className = 'databuff-orb'
  const heading = document.createElement('h1')
  heading.textContent = randomGreeting()
  const subheading = document.createElement('p')
  subheading.textContent = '查询服务、指标、日志与链路，或生成一份可重复查看的分析报告'

  const suggestions = document.createElement('div')
  suggestions.className = 'databuff-suggestions'
  const suggestionsHeader = document.createElement('div')
  suggestionsHeader.className = 'databuff-suggestions-header'
  suggestionsHeader.innerHTML = '<strong>推荐问题</strong>'
  const refresh = document.createElement('button')
  refresh.type = 'button'
  refresh.textContent = '换一批'
  suggestionsHeader.appendChild(refresh)
  const list = document.createElement('div')
  list.className = 'databuff-question-grid'
  list.dataset.databuffQuestions = ''
  suggestions.append(suggestionsHeader, list)

  let offset = 0
  refresh.addEventListener('click', () => {
    offset = (offset + 4) % QUESTIONS.length
    renderQuestions(panel, offset)
    heading.textContent = randomGreeting(heading.textContent ?? undefined)
  })
  list.addEventListener('click', (event) => {
    const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('[data-question]') : null
    if (button?.dataset.question) {
      setComposerText(root, button.dataset.question)
    }
  })

  panel.append(title, flow, orb, heading, subheading, suggestions)
  renderQuestions(panel, offset)
  return panel
}

export function mountDataBuffHero(): () => void {
  const style = document.createElement('style')
  style.id = 'databuff-chatbi-hero-style'
  style.textContent = `
    /* DSH 客户端主题（dsh-client-ui-theme）在支持时全局声明
       \`*,:before,:after { corner-shape: var(--dsw-corner-shape) }\`，
       并把变量设为 superellipse(1.5)。它会把所有 \`border-radius:50%\`
       的方框画成“超椭圆（squircle）”而不是正圆：光球会变成圆角方形，
       内部旋转的高光会沿方角描边扫过，看上去轨迹不在圆心。需要真圆或
       药丸形的元素统一补 \`corner-shape:round\`（DSH 自身组件也是这么做的）。 */
    [data-phase="hero"] { background: radial-gradient(circle at 12% 6%,#e7ebff 0,transparent 34%),radial-gradient(circle at 86% 18%,#e4f8f3 0,transparent 32%),#f8faff; }
    [data-phase="hero"] [data-conversation-scroll] { justify-content:flex-start!important; padding-top:36px!important; }
    [data-phase="hero"] [data-composer-seat] { margin-top:14px!important; }
    [data-phase="hero"] [class*="heroWorkspaceRow"] > button[aria-haspopup="menu"]:first-child { display:none!important; }
    [data-phase="hero"] [class*="heroWorkspaceRow"]:empty { display:none!important; }
    .databuff-hero { width:min(1180px,calc(100% - 48px)); margin:0 auto; color:#12213b; font-family:Inter,"Microsoft YaHei",system-ui,sans-serif; }
    .databuff-capability-title { width:max-content; margin:0 auto 20px; padding:8px 22px; border:1px solid #c8b8ff; border-radius:999px; corner-shape:round; background:#eee9ff; color:#5033a5; font-weight:750; letter-spacing:.5px; }
    .databuff-capability-flow { display:grid; grid-template-columns:repeat(7,minmax(94px,1fr)); gap:14px; align-items:stretch; }
    .databuff-capability-card { position:relative; min-height:88px; padding:14px 8px 10px; border:1px solid #cbd7eb; border-radius:15px; background:rgba(255,255,255,.72); text-align:center; box-shadow:0 8px 24px rgba(67,83,130,.06); }
    .databuff-capability-card:not(:last-child)::after { content:'→'; position:absolute; right:-13px; top:34px; color:#91a0b8; }
    .databuff-capability-card span { display:grid; place-items:center; width:23px; height:23px; margin:0 auto 7px; border-radius:50%; corner-shape:round; background:#7250e8; color:white; font-size:12px; font-weight:800; }
    .databuff-capability-card strong,.databuff-capability-card small { display:block; }
    .databuff-capability-card strong { font-size:14px; }
    .databuff-capability-card small { margin-top:4px; color:#64748b; font-size:11px; }
    /* 光斑同心：主渐变、晶体盘、白点高光、内外阴影一律以圆心 50% 50% 为基准，offset 全部归零 */
    .databuff-orb { position:relative; width:78px; height:78px; margin:28px auto 12px; overflow:hidden; border:1px solid rgba(164,187,255,.7); border-radius:50%; corner-shape:round; background:radial-gradient(circle at 50% 50%,rgba(255,255,255,.98) 0 6%,rgba(196,239,255,.72) 20%,rgba(126,102,240,.72) 47%,rgba(101,203,231,.58) 70%,rgba(240,246,255,.92) 100%); box-shadow:inset 0 0 26px rgba(56,55,178,.2),inset 0 0 9px rgba(255,255,255,.45),0 0 12px #fff,0 0 42px rgba(111,155,255,.5); animation:databuff-orb-float 4s ease-in-out infinite; }
    .databuff-orb::before,.databuff-orb::after { content:''; position:absolute; border-radius:50%; corner-shape:round; filter:blur(5px); mix-blend-mode:screen; }
    .databuff-orb::before { inset:9px; background:conic-gradient(from 210deg,#7448d7 0 18%,#a77bff 32%,#82e5f4 46%,#7043d2 63%,#e9a5ff 78%,#7448d7 100%); opacity:.6; animation:databuff-crystal-orbit 5s linear infinite; }
    .databuff-orb::after { width:21px; height:21px; left:50%; top:50%; transform:translate(-50%,-50%); background:radial-gradient(circle at 50% 50%,rgba(255,255,255,.98) 0 17%,rgba(255,255,255,.78) 34%,rgba(198,231,255,.42) 59%,rgba(255,255,255,0) 78%); box-shadow:0 0 10px rgba(255,255,255,.85),0 0 18px rgba(208,191,255,.5); animation:databuff-spot-pulse 3.4s ease-in-out infinite; }
    @keyframes databuff-crystal-orbit { 0% { transform:rotate(0deg) scale(.95); } 50% { transform:rotate(180deg) scale(1.06); } 100% { transform:rotate(360deg) scale(.95); } }
    @keyframes databuff-spot-pulse { 0%,100% { transform:translate(-50%,-50%) scale(.86); opacity:.78; } 50% { transform:translate(-50%,-50%) scale(1.08); opacity:1; } }
    @keyframes databuff-orb-float { 50% { transform:translateY(-5px); box-shadow:inset 0 0 28px rgba(56,55,178,.24),inset 0 0 10px rgba(255,255,255,.55),0 0 14px #fff,0 0 52px rgba(128,117,255,.6); } }
    .databuff-hero h1 { margin:0; text-align:center; color:#07152f; font-size:30px; line-height:1.35; }
    .databuff-hero>p { margin:8px 0 0; text-align:center; color:#718096; font-size:13px; }
    .databuff-suggestions { margin-top:22px; }
    .databuff-suggestions-header { display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; }
    .databuff-suggestions-header button { border:0; background:transparent; color:#4769da; cursor:pointer; }
    .databuff-question-grid { display:grid; grid-template-columns:1fr 1fr; gap:10px 14px; }
    .databuff-question { display:grid; grid-template-columns:25px 1fr 16px; align-items:center; gap:9px; min-height:54px; padding:8px 14px; border:1px solid #dce3f2; border-radius:13px; background:rgba(255,255,255,.9); color:#283953; text-align:left; cursor:pointer; box-shadow:0 8px 24px rgba(45,62,100,.05); }
    .databuff-question:hover { border-color:#9fb4ff; transform:translateY(-1px); }
    .databuff-question span { display:grid; place-items:center; width:23px; height:23px; border-radius:7px; background:#edf2ff; color:#526de8; font-size:12px; }
    .databuff-question b { font-size:13px; font-weight:550; }
    .databuff-question i { color:#8da0bd; font-style:normal; font-size:20px; }
    .databuff-role-picker { position:relative; display:inline-flex; align-items:center; }
    .databuff-role-trigger { display:inline-flex; align-items:center; gap:6px; padding:5px 9px; border:0; border-radius:8px; background:transparent; color:#40506a; font-size:12px; white-space:nowrap; cursor:pointer; }
    .databuff-role-trigger:hover { background:#edf2ff; color:#3659c8; }
    .databuff-role-picker[data-role-locked="true"] .databuff-role-trigger { cursor:default; }
    .databuff-role-picker[data-role-locked="true"] .databuff-role-trigger:hover { background:transparent; color:#40506a; }
    .databuff-role-trigger span { display:inline-grid; place-items:center; min-width:15px; height:15px; color:#314462; font-size:12px; font-weight:700; }
    .databuff-role-trigger b { color:#1f43b4; font-weight:600; }
    .databuff-role-trigger i { display:inline-flex; color:#adb2b8; font-style:normal; }
    .databuff-role-trigger i svg { display:block; }
    .databuff-role-menu { position:fixed; z-index:2147483000; display:grid; gap:2px; min-width:136px; padding:4px; border:1px solid #dce3f2; border-radius:10px; background:#fff; box-shadow:0 10px 28px rgba(45,62,100,.16); }
    .databuff-role-menu[hidden] { display:none; }
    .databuff-role-menu button { display:flex; align-items:center; gap:8px; padding:7px 10px; border:0; border-radius:7px; background:transparent; color:#283953; font-size:12px; text-align:left; white-space:nowrap; cursor:pointer; }
    .databuff-role-menu button:hover { background:#edf2ff; color:#3659c8; }
    .databuff-role-menu button[aria-checked="true"] { background:#e3e8ff; color:#1f43b4; font-weight:600; box-shadow:inset 0 0 0 1px #4f6fe0; }
    .databuff-role-menu span { display:inline-grid; place-items:center; min-width:15px; height:15px; color:#314462; font-size:12px; font-weight:700; }
    @media(max-width:900px){.databuff-capability-flow{grid-template-columns:repeat(4,1fr)}.databuff-capability-card:nth-child(n+5){display:none}.databuff-question-grid{grid-template-columns:1fr}.databuff-hero{width:calc(100% - 24px)}}
  `
  document.head.appendChild(style)

  const sync = () => {
    // Hero: editable role picker. Active conversation: the same picker stays
    // visible as a read-only badge, so the chosen role remains on screen.
    for (const root of document.querySelectorAll('[data-phase="hero"],[data-phase="active"]')) {
      const seat = root.querySelector('[data-composer-seat]')
      if (!seat) continue
      if (root.getAttribute('data-phase') === 'hero' && !root.querySelector('[data-databuff-hero]')) {
        seat.parentElement?.insertBefore(createPanel(root), seat)
      }
      const locked = root.getAttribute('data-phase') !== 'hero'
      const stack = seat.firstElementChild
      const mounted = seat.querySelector('[data-databuff-roles]')
      if (mounted instanceof HTMLElement) {
        // 宿主工具栏可能晚于插件挂载，锚点出现后把选择器搬到正确位置
        placeRolePicker(seat, mounted, stack)
        setRolePickerLocked(mounted, locked)
      } else {
        placeRolePicker(seat, createRolePicker(root, locked), stack)
      }
    }
    for (const root of document.querySelectorAll('[data-phase="hero"]')) {
      for (const node of root.querySelectorAll('span')) {
        if (node.textContent?.trim() === '\u63a2\u7d22\u672a\u81f3\u4e4b\u5883') {
          const shell = node.parentElement?.parentElement?.parentElement
          if (shell) shell.style.display = 'none'
        }
      }
    }
    for (const panel of document.querySelectorAll('[data-databuff-hero]')) {
      if (!panel.closest('[data-phase="hero"]')) panel.remove()
    }
    for (const roles of document.querySelectorAll('[data-databuff-roles]')) {
      if (!roles.closest('[data-phase="hero"],[data-phase="active"]')) {
        // A picker outside any conversation phase must not leave listeners behind.
        closeRoleMenu()
        roles.remove()
      }
    }
  }
  const observer = new MutationObserver(sync)
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-phase'] })
  sync()
  return () => {
    observer.disconnect()
    closeRoleMenu()
    style.remove()
    document.querySelectorAll('[data-databuff-hero]').forEach(node => node.remove())
    document.querySelectorAll('[data-databuff-roles]').forEach(node => node.remove())
  }
}
