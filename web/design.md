# Health4AI web — performance-preserving UI contract

Scope: website performance pass (2026-09-10), not a redesign or iOS specification.

## Existing visual system

Use the website tokens documented in [the root design contract](../design.md#website-2026-11-16)
and current Tailwind typography, spacing and responsive breakpoints.
That contract also covers the lightened `neutral-500`/`neutral-600` text grays.
Do not substitute a different venture's design system. The visual baseline is the
2026-12-22 refresh below.

## Visual refresh (2026-12-22, requested by Jeff)

- **One brand color.** Every page uses pink. Green is no longer a brand color on the website.
  Utilities: `text-brand` (links and marks), `bg-brand-fill` with `hover:bg-brand-fill-hover`
  (behind white text), `bg-brand/10` and `border-brand/30` (tints).
- **No emoji or text glyphs as icons.** `performance.test.mjs` fails the build if one returns. Use
  `Icon.astro` (check, cross, chevron) instead. When a mark is the answer, as in a comparison
  table, show "Yes" or "No" beside it, or give it a `label` if other text follows. Decorative
  marks, such as checklist ticks and chevrons, stay unlabelled.
- **Hero.** Solid white heading up to 76px, the real Connection screen in a phone frame, and the
  logo's heartbeat drawn as the full-width line that crops the phone. The line draws once in 1.6s
  and stays. From 640 to 1023px it shifts left with the page width, so the whole beat ends before
  the phone and never crosses its text. Replace `src/assets/app-connection.png` when that app
  screen changes.
- **Tracker flow.** Three columns joined by curves when its container is 660px or wider, one column
  below that. It is a container query because `/how-it-works/` gives it a narrower column.
- **Sections** alternate the page color and `--surface`, separated by space, not by boxed cards.
  Section headings are 28 to 44px. The closing download band is solid `--accent-fill` with an
  inverted white button.
- **Sample data.** The answer chart and the Sheet preview share one `week` array in
  `HomeDetails.astro`. Sentences about it must be derivable from it, and both carry an "Example"
  label. Sheet headings are copied from `DailySummaryBuilder.swift`.
- **Proof line.** Apple Watch is the largest source and Oura second, measured 2026-12-22 after
  summing every name the watch has had. Do not restore the "It's Oura" line.
- Inner pages use the logo mark in the nav and a 30px (phone) or 48px heading. Blog posts are the
  exception: long titles stay at 24px or 30px.
- **Inline links are underlined** (`main p` and `main li` rule in `Layout.astro`), because pink and
  the grey body text are nearly the same lightness.

## Brand image pattern

`BrandLogo.astro` uses Astro's build-time image pipeline and the existing
`public/logo.png` source. Generate WebP widths 32, 64 and 96; do not commit
generated assets. Declare the rendered size explicitly and preserve existing
classes, clipping and alternate text.

- Navigation and blog brand marks retain the 32px square box.
- The homepage footer retains the decorative 20px mark and empty alternate text.
- Logo optimization must not move adjacent text, links or form controls.

### Logo heartbeat (2026-12-22)

`<BrandLogo beat />` adds one heartbeat over the unchanged image: a white segment travels the
logo's own ECG line and the peak dot swells as it passes. Used in every page's nav. The 20px footer mark stays still.

- Plays once, 400ms after load, for 1.1s, then once each time the surrounding link is hovered
  (on devices that hover) or keyboard-focused. Never loops. CSS only.
- Line: white, 24 units wide in the logo's 1024-unit space, about 0.75px at 32px. Dot: radius 19
  growing to 36. No glow, blur or shadow. Wider strokes fill in the spike at 32px.
- Hover and focus append a second animation and keep the finished load animation in the list.
  Replacing it would replay the beat when the pointer leaves.
- Under reduced motion the overlay is `display: none`. The static logo already shows the line, so
  the "stroke offset to zero" rule below does not apply to it.

## Motion and critical content

- Homepage heading, explanation, trust checklist and App Store CTA are visible
  immediately. Do not reintroduce staggered fade-in entrance classes.
- Homepage motion is the logo heartbeat, the hero line's single draw and the tracker-flow pulses.
  There are no floating cards, breathing rings or pulsing button glows.
- Under `prefers-reduced-motion: reduce`, disable those decorative animations,
  including the tracker-flow pulses. Set ECG stroke offset to zero so the line remains
  visible; disabling the animation must not erase the diagram.
- Shared homepage styles remain on the homepage because HomeHero and HomeDetails
  are static component extractions, not new hydrated islands.

## Hero trust checklist (2026-10-26)

The hero carries a semibold 16px four-item checklist with accent check marks,
directly above the App Store CTA, replacing the sample-value metric pills. Below 640px
the CTA and its note come first and the checklist follows, so the first-visit cookie
panel does not cover the download button (D1979, 2026-12-22).
Every item must stay backed by README or FAQ text (free iOS app; Google Sheet or
Supabase project you own; health4.ai never stores or has access to your health
data; open source on GitHub). The hero paragraph was intentionally cut to its
first sentence, the step chip row was removed, and the decorative glow blobs
were removed on purpose and must not return. Sample values
carry an "Example" label; never present sample numbers as live data.

## Preserve behavior and meaning

Keep copy, disclaimers, links and analytics hooks unchanged unless a change is
explicitly intended (e.g. the 2026-09-24 App Store launch copy update, which
retired the waitlist/TestFlight-consent forms and their `WaitlistClient.astro`
wiring — the component file is kept, unused, rather than deleted, since
nothing else imports it). The primary CTA everywhere is now "Download on the
App Store" linking to the App Store listing. No page should ask a visitor to
join a waitlist for an app that already ships.

## Legacy-setup notice

Blog posts written before the 2026-09-12 setup correction set `legacySetup: true` in their
frontmatter, which renders an `<aside role="note">` above the article: neutral-700 border,
neutral-900/60 fill, neutral-300 text, underlined link. It is set per post and never
inherited, so new posts do not get it. Keep an explicit `{' '}` at tag boundaries inside it:
the build drops line-break whitespace there, and the notice rendered "written.health4.ai"
until that was added.

The same whitespace-collapse recurs on any plain inline `<p>...text<a>...</a>text...</p>`
where the link starts or ends its own source line — not only inside the legacy-setup aside.
Found again 2026-09-23 on `about.astro`/`contact.astro` ("see thePrivacy Policy", "license
onGitHub"). Same fix: an explicit `{' '}` at the line boundary next to the `<a>`.

## Optional analytics consent (2026-11-16)

The root [Website contract](../design.md#website-2026-11-16) owns the consent colour,
control and visible persistence-failure rules. The fixed cookie-choice panel uses those tokens,
16px viewport gutters and a 720px maximum width. Accept and Decline have equal
visual weight and at least 44px touch height. Text wraps before controls at 375px.
Below 640px the panel is compact (13px text, 12px padding, two equal full-width buttons).
While the panel is open the page reserves its height (`--consent-space`) as scroll padding and end
padding, so a link or toggle reached by keyboard is never hidden under it (D1980).
Cookie choices remains available at the page end with a 44px touch target.
Global Privacy Control overrides saved acceptance; the reopened banner explains it and
disables Accept. Unwritable storage keeps analytics off and exposes the existing recovery
message. Recovery saves the new choice before reloading previously stopped vendor code.
The panel is a labeled region, not a focus-trapping modal. No vendor loads before
acceptance; PostHog replay stays disabled and Clarity recording is named explicitly.
The no-vendor build shows no banner. Review both 375px and 1440px renders.

## Comparison tables, code and notes (2026-12-22)

- Wide comparison tables scroll inside their own box. On `/compare/` the first column is
  `sticky left-0 z-10` with an opaque `#0a0c1a` fill that matches the page (`#0e0f19` on row
  hover, the same tint as the rest of the row), and row labels are `<th scope="row">`. Give
  phones a visible "swipe the table sideways" hint.
- Blog code uses Shiki's `github-dark-default` theme, set in `astro.config.mjs`. Its comments
  (`#8b949e` on `#0d1117`) clear the 4.5:1 contrast minimum; the default theme's did not.
  Put instructions a reader must follow in the text, not in code comments.
- Blog notes (`blockquote`) use the body gray `#a0aec0`, not italic, because they carry
  corrections.

## Verification

Normal builds run emitted-output performance and mocked-form tests. Review the
375px and 1440px renders for preserved hierarchy, wrapping, logo fidelity and
control visibility. Browser-check the actual form separately from the
source comparison. Independent code review and Sasha's rendered gate are required
before merge. Publication requires separate approval.

Apply the canonical [AI-tells rubric](/Users/jgl/claude-agents/docs/operations/ai-tells-rubric.md)
to the rendered change; this focused contract is not a full site design audit.
