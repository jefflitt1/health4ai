// The dashboard's read key, kept in this tab's sessionStorage: moving to the setup page and back, or
// reloading, keeps the dashboard open. Restored tabs can retain a copy. Where storage is
// refused (some private windows), the key is not kept and each page load asks for it again.

const ENTRY = 'h4a-read-key'

type KeyStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

/** This tab's sessionStorage, or undefined where the browser refuses it. */
export function tabStorage(): KeyStorage | undefined {
  try { return sessionStorage } catch { return undefined }
}

/** The saved read key, or '' when none is saved or storage is refused. */
export function savedKey(store: KeyStorage | undefined): string {
  try { return store?.getItem(ENTRY) ?? '' } catch { return '' }
}

export function saveKey(store: KeyStorage | undefined, key: string) {
  try { store?.setItem(ENTRY, key) } catch { /* not kept: the next page load asks again */ }
}

export function forgetKey(store: KeyStorage | undefined): boolean {
  if (!store) return false
  try {
    try { store.removeItem(ENTRY) } catch { store.setItem(ENTRY, '') }
    return !store.getItem(ENTRY)
  } catch { return false }
}
