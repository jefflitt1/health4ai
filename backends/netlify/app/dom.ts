// Small DOM builders for the dashboard, and the colours the sleep section and the Night view share.
// Text always goes in as text nodes, never HTML.

type Child = Node | string | number | null | undefined | false

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v
    else node.setAttribute(k, v)
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) node.append(typeof c === 'number' ? String(c) : c)
  return node
}

const SVG = 'http://www.w3.org/2000/svg'

export function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}, ...children: Child[]): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG, tag)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v))
  for (const c of children) if (c !== null && c !== undefined && c !== false) node.append(typeof c === 'number' ? String(c) : c)
  return node
}

// Sleep stages as Apple Health colours them; CPAP event types; both differ in lightness as well as hue.
export const STAGE_COLOR = { deep: '#5e5ce6', core: '#0a84ff', rem: '#5ac8fa', awake: '#ff7a59' } as const
export const STAGE_LABEL = { deep: 'Deep', core: 'Core', rem: 'REM', awake: 'Awake' } as const
export const EVENT_COLOR = { obstructive: '#ff9f0a', hypopnea: '#64d2ff', central: '#bf5af2', unclassified: '#8e8e93' } as const
export const EVENT_LABEL = { obstructive: 'Obstructive', central: 'Central', hypopnea: 'Hypopnea', unclassified: 'Unclassified' } as const
export const LEAK_COLOR = '#64d2ff'
export const LARGE_LEAK_COLOR = '#ff453a'

/** A coloured square for a legend, hidden from screen readers (the text beside it says it). */
export const swatch = (color: string) => el('span', { class: 'swatch', style: `background:${color}`, 'aria-hidden': 'true' })

/**
 * The header a view opens with: a link back to the dashboard, its title, one line beneath, an optional
 * note, and an optional control on the right (it drops under the text on a phone). The title can take
 * focus, so a view that replaces the control just used can put focus there instead of losing it.
 */
export function viewHead({ title, subtitle, note, trailing }: { title: string; subtitle: string; note?: string; trailing?: Child }): HTMLElement {
  return el('header', { class: 'view-head' },
    el('a', { class: 'back', href: '#', 'data-home': '' }, el('span', { 'aria-hidden': 'true' }, '‹'), 'Dashboard'),
    el('div', { class: 'view-head-row' }, el('div', { class: 'stack tight' },
      el('h2', { class: 'title', tabindex: '-1' }, title),
      subtitle ? el('span', { class: 'muted small' }, subtitle) : null,
      note ? el('span', { class: 'muted small' }, note) : null),
    trailing))
}

/** A summary tile: a label, a big value, and a line beneath. */
export function tile(label: string, value: Child, detail?: Child, extra?: Child): HTMLElement {
  return el('div', { class: 'tile' },
    el('span', { class: 'tile-label' }, label),
    el('div', { class: 'tile-value' }, el('strong', {}, value), extra),
    detail ? el('span', { class: 'tile-detail' }, detail) : null)
}
