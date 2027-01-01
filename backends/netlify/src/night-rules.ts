// Rules the Nights API and the dashboard share, kept in a module with no imports so the page can
// use them too.

export type EventCategory = 'obstructive' | 'central' | 'hypopnea' | 'unclassified'
/** The CPAP event categories AHI counts. */
export const AHI_CATEGORIES: EventCategory[] = ['obstructive', 'central', 'hypopnea', 'unclassified']

/** Compliance: a Night with at least this much mask-on time (the usual 4-hour adherence mark). */
export const COMPLIANT_HOURS = 4

/** A large leak: mask leak above this many L/min, the level ResMed treats as a large leak. */
export const LARGE_LEAK_LPM = 24
