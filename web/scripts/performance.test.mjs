import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(process.env.PERF_DIST || 'dist');
const html = (route) => readFileSync(resolve(root, route, 'index.html'), 'utf8');

test('export troubleshooting leads to both setup options before the checklist', () => {
  const article = html('blog/apple-health-export-only-30-days-ios-27');
  const start = article.indexOf('What health4ai does about it');
  const end = article.indexOf('A quick checklist', start);
  assert.ok(start > 0 && end > start);
  assert.match(article.slice(start, end), /<a [^>]*href="\/setup\/"[^>]*>Set up Google Sheets or a database<\/a>/);
  assert.ok(html('setup').includes('Connect Google'));
});

for (const route of ['', 'blog', 'blog/apple-health-data-schema']) {
  test(`optimized logo is wired into ${route || '/'}`, () => {
    const page = html(route);
    const logo = page.match(/<img[^>]+alt="health4.ai"[^>]*>/)?.[0];
    assert.ok(logo, 'Rendered brand image exists');
    assert.match(logo, /srcset="[^"]+ 32w,[^"]+ 64w,[^"]+ 96w"/);
    assert.match(logo, /width="32"/);
    const src = logo.match(/src="([^"]+)"/)[1];
    assert.match(src, /\.webp$/);
    assert.ok(statSync(resolve(root, `.${src}`)).size < 4000);
  });
}

test('critical hero content has no entrance delay and reduced motion is supported', () => {
  const page = html('');
  assert.ok(!/class="hero-in/.test(page), 'Critical content must render without entrance animation');
  const css = [...page.matchAll(/href="([^"]+\.css)"/g)]
    .map((match) => readFileSync(resolve(root, `.${match[1]}`), 'utf8')).join('\n') + page;
  // Split the CSS into motion-allowed blocks and everything else.
  const marker = /@media \(prefers-reduced-motion:\s*no-preference\)\s*\{/g;
  let allowed = '', rest = '', from = 0;
  for (let m; (m = marker.exec(css)); from = marker.lastIndex) {
    rest += css.slice(from, m.index);
    let end = marker.lastIndex;
    for (let depth = 1; depth > 0 && end < css.length; end += 1) depth += { '{': 1, '}': -1 }[css[end]] ?? 0;
    allowed += css.slice(marker.lastIndex, end);
    marker.lastIndex = end;
  }
  rest += css.slice(from);
  for (const name of ['hero-draw', 'tf-travel']) {
    const runs = new RegExp(`animation(?:-name)?:[^;}]*${name}`);
    assert.match(allowed, runs, `${name} runs when motion is allowed`);
    assert.doesNotMatch(rest, runs, `${name} must not run under reduced motion`);
  }
  assert.match(rest, /\.hero-line[^{]*\{[^}]*stroke-dashoffset:0/, 'The heartbeat line stays visible without motion');
});

for (const route of ['', 'blog', 'blog/apple-health-data-schema']) {
  test(`logo heartbeat plays once per trigger and is off under reduced motion on ${route || '/'}`, () => {
    const page = html(route);
    assert.equal(page.match(/<svg class="brand-beat"[^>]*aria-hidden="true"/g)?.length, 1, 'One decorative beat, in the nav only');
    const css = [...page.matchAll(/href="([^"]+\.css)"/g)]
      .map((match) => readFileSync(resolve(root, `.${match[1]}`), 'utf8')).join('\n') + page;
    const rules = [...css.matchAll(/\.brand-beat-(?:line|dot)[^{]*\{([^}]*)\}/g)].map((match) => match[1]);
    const animated = rules.filter((rule) => rule.includes('animation'));
    assert.equal(animated.length, 6, 'Load, hover and focus rules are shipped for the line and the dot');
    const allowed = css.indexOf('@media (prefers-reduced-motion:no-preference){.brand-beat');
    const frames = css.indexOf('@keyframes beat-line-load', allowed);
    assert.ok(allowed >= 0 && frames > allowed, 'The beat has its own motion-allowed block');
    const motion = css.slice(allowed, frames);
    assert.match(motion, /^[^{]+\{\.brand-beat(?:\[[^\]]+\])?\{[^}]*display:block/, 'Shown only when motion is allowed');
    assert.equal(motion.match(/animation:/g)?.length, 6, 'Every beat animation is inside the motion-allowed block');
    for (const part of ['line', 'dot']) {
      for (const state of ['hover', 'focus-visible']) {
        assert.match(motion, new RegExp(`a:${state} \\.brand-beat-${part}[^{]*\\{[^}]*beat-${part}-again`), `${state} plays the ${part}`);
      }
      for (const run of ['load', 'again']) {
        assert.ok(css.includes(`@keyframes beat-${part}-${run}{`), `beat-${part}-${run} keyframes are shipped`);
      }
    }
    for (const rule of animated) {
      assert.ok(!/infinite/.test(rule), 'The beat never loops');
      // Dropping the load animation on hover would replay it when the pointer leaves.
      assert.match(rule, /beat-(?:line|dot)-load/, 'Hover and focus keep the finished load animation');
    }
    assert.match(css, /\.brand-beat(?:\[[^\]]+\])?\{display:none\}/, 'Hidden unless motion is allowed');
  });
}

const APP_STORE_URL = 'https://apps.apple.com/app/health4ai/id6783074944';

test('homepage leads with an App Store download CTA and no leftover waitlist copy', () => {
  const page = html('');
  assert.ok(page.includes(APP_STORE_URL), 'App Store URL is linked on the homepage');
  assert.match(page, /Download on the App Store/);
  assert.ok(page.includes('Not a medical device'));
  assert.ok(page.includes('Supabase option schema'));
  // Neon and local Docker are NOT supported backends: the app writes through a Supabase Edge Function
  // or a Netlify site deployed from backends/netlify, and no other ingest path exists. This used to assert those
  // panels were present, i.e. it guarded the false claim. It now guards against it returning.
  assert.ok(!page.includes('tab-neon') && !page.includes('tab-local'), 'Neon / local Docker setup panels must not return');
  // The app has shipped: no page should still ask a visitor to join a waitlist or
  // request a TestFlight invite. WaitlistClient.astro's own submit wiring
  // (kept in the repo, unused) contains these tokens, so its absence here also
  // proves it is no longer rendered.
  for (const stale of ['Join the waitlist', 'Join waitlist', 'Notify me', 'waitlist-form', 'tf-consent', 'submitWaitlist', 'consent_testflight', 'invite-only TestFlight', 'request a beta invite', 'shared with Apple']) {
    assert.ok(!page.includes(stale), `stale waitlist/TestFlight copy must not remain: ${stale}`);
  }
});

for (const [route, label] of [
  ['setup', 'setup'],
  ['compare', 'compare'],
  ['mcp-tools', 'mcp-tools'],
  ['how-it-works', 'how-it-works'],
]) {
  test(`${label} page points its download CTA at the App Store, not a waitlist`, () => {
    const page = html(route);
    assert.ok(page.includes(APP_STORE_URL), `${route} links the App Store`);
    assert.ok(!page.includes('Join the waitlist') && !page.includes('Join waitlist'), `${route} has no waitlist CTA`);
  });
}

// Checked against real data 2026-12-22: Apple Watch leads once every name the device has had is
// summed, and Oura is second. The old line said Oura was first.
const PROOF_LINE = "One user's database pulls from more than 40 devices and apps. Apple Watch contributes the most data, with Oura second.";

for (const [route, label] of [
  ['', 'homepage'],
  ['how-it-works', 'how-it-works'],
]) {
  test(`tracker flow section and proof line render on ${label}`, () => {
    const page = html(route);
    assert.ok(page.includes('id="tracker-flow"'), `${label} renders the tracker-flow section`);
    assert.ok(page.includes('Every tracker that shares with Apple Health'), `${label} has the tracker-flow heading`);
    const text = page.replace(/&#39;|&#x27;/g, "'");
    assert.ok(text.includes(PROOF_LINE), `${label} renders the proof line`);
    assert.ok(!/biggest source/i.test(text), `${label} must not call Oura the biggest source`);
    assert.ok(page.includes('Oura'), `${label} names Oura as a tracker source`);
    assert.match(page, /WHOOP does not share Recovery or Strain/, `${label} keeps the honest footnote`);
  });
}


// Posts flagged legacySetup carry a banner saying where the app sends data now. It said "syncs
// only to a Supabase project you own" after 1.0.2 made a Google Sheet in the reader's own Drive
// the default destination, so the one sentence about data flow on those pages named the wrong
// place. Both destinations are the reader's own; the banner must name both.
test('legacy-setup banner names both destinations the app writes to', () => {
  const page = html('blog/healthkit-mcp-engineering');
  const banner = page.match(/<aside role="note"[\s\S]*?<\/aside>/)?.[0];
  assert.ok(banner, 'legacy post renders the setup banner');
  assert.ok(!/syncs only to a Supabase project/.test(banner), 'banner must not say Supabase is the only destination');
  assert.match(banner, /Google Sheet in your own Google Drive/);
  assert.match(banner, /Supabase project you own/);
});

// health4ai 1.0.7 added a third destination: a Netlify site the reader deploys from this repository
// (backends/netlify). The pages that list where the app sends data must name it, and the setup page
// must give the steps: the deploy button, the setup secret, a Device key, and the app's
// "Your Netlify site" connection.
const DEPLOY_URL = 'https://app.netlify.com/start/deploy?repository=https://github.com/jefflitt1/health4ai&base=backends/netlify';
test('the pages that list destinations name the Netlify site, and setup gives its steps', () => {
  const setup = html('setup');
  assert.ok(setup.includes(DEPLOY_URL), 'setup links the deploy button');
  for (const step of ['setup_secret', 'Device key', 'Your Netlify site', 'HEALTHKIT_USER_ID']) {
    assert.ok(setup.includes(step), `setup page names ${step}`);
  }
  assert.match(html(''), /Supabase project or Netlify site you own/);
  assert.match(html('how-it-works'), /Netlify site/);
  assert.doesNotMatch(html('how-it-works'), /Supabase only:/);
  assert.ok(setup.includes('id="netlify"'));
  assert.match(readFileSync(resolve(root, 'llms.txt'), 'utf8'), /Netlify site/);
});

test('no page uses emoji or text glyphs as icons', () => {
  const pages = readdirSync(root, { recursive: true }).filter((name) => name.endsWith('.html'));
  assert.ok(pages.length >= 60, `expected the whole site, found ${pages.length} pages`);
  const found = pages.flatMap((name) => {
    const text = readFileSync(resolve(root, name), 'utf8');
    return [...text.matchAll(/[\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{1F000}-\u{1FAFF}\u{FE0F}▾›]/gu)].map((m) => `${name}: ${m[0]}`);
  });
  assert.deepEqual(found, []);
});

test('the homepage asks visitors to use their own LLM, not one named product', () => {
  assert.ok(html('').includes('Ask your LLM anything'));
  assert.ok(!html('').includes('Ask Claude / Cursor anything'));
});
