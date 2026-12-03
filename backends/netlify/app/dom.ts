// Small DOM builders for the dashboard. Text always goes in as text nodes, never HTML.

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
