import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(process.env.PERF_DIST || 'dist');
const files = readdirSync(root, { recursive: true });
const read = (name) => readFileSync(resolve(root, name), 'utf8');
const pages = files.filter((name) => name.endsWith('.html')).map((name) => [name, read(name)]);
const css = files.filter((name) => name.endsWith('.css')).map(read).join('\n')
  + pages.map(([, page]) => page).join('\n');

const hexToLinear = (hex) => [1, 3, 5].map((i) => {
  const c = parseInt(hex.slice(i, i + 2), 16) / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});
// Tailwind ships its palette as oklch. Standard OKLab to linear sRGB matrices, clipped to gamut.
const oklchToLinear = (lightness, chroma, hue) => {
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((c) => Math.min(1, Math.max(0, c)));
};
const luminance = (color) => {
  const oklch = color.match(/^oklch\(([\d.]+)% ([\d.]+) ([\d.]+)\)$/);
  assert.ok(oklch || /^#[0-9a-f]{6}$/i.test(color), `cannot read the color "${color}"`);
  const [r, g, b] = oklch
    ? oklchToLinear(Number(oklch[1]) / 100, Number(oklch[2]), Number(oklch[3]))
    : hexToLinear(color);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
};

// Body, code panel, card surface, Tailwind neutral-900.
const BACKGROUNDS = ['#0a0c1a', '#06070f', '#0f1225', '#171717'];

for (const token of ['--color-neutral-500', '--color-neutral-600', '--muted']) {
  test(`${token} is readable as small text on every dark surface`, () => {
    const values = [...css.matchAll(new RegExp(`${token}:\\s*([^;}]+)`, 'g'))].map((m) => m[1].trim());
    assert.ok(values.length, `${token} is shipped`);
    for (const value of values) {
      assert.match(value, /^#[0-9a-f]{6}$/i, `${token} is the overridden hex value`);
      for (const background of BACKGROUNDS) {
        const ratio = contrast(value, background);
        assert.ok(ratio >= 4.5, `${value} on ${background} is ${ratio.toFixed(2)}:1`);
      }
    }
  });
}

const cssVariable = (name) => css.match(new RegExp(`${name}:\\s*([^;}]+)`))?.[1].trim();

// Solid fills an element can have, resting or on hover. Translucent tints are skipped; any other
// value that cannot be resolved reaches luminance() and fails there.
const solidFills = (tag) => {
  const classes = (tag.match(/\sclass="([^"]*)"/)?.[1] ?? '').split(/\s+/);
  const utilities = classes
    .map((name) => name.match(/^(?:[a-z-]+:)*bg-(.+)$/)?.[1])
    .filter((name) => name && name !== 'transparent' && !name.includes('/'))
    .map((name) => (name.startsWith('[') ? name.slice(1, -1) : cssVariable(`--color-${name}`) ?? name));
  const inline = [...(tag.match(/\sstyle="([^"]*)"/)?.[1] ?? '').matchAll(/background(?:-color)?:\s*([^;]+)/g)]
    .map(([, value]) => value.trim())
    .filter((value) => !value.startsWith('rgba('))
    .map((value) => cssVariable(value.match(/^var\((--[\w-]+)\)$/)?.[1]) ?? value);
  return [...utilities, ...inline];
};

test('white text is readable on every solid button fill, including on hover', () => {
  let storeButtons = 0;
  const failures = [];
  for (const [name, page] of pages) {
    for (const [tag] of page.matchAll(/<[a-z][^>]*\sclass="[^"]*(?<![\w:-])text-white(?![\w/-])[^>]*>/g)) {
      const fills = solidFills(tag);
      if (fills.length && tag.includes('apps.apple.com/app/health4ai/')) storeButtons += 1;
      for (const fill of fills) {
        const ratio = contrast('#ffffff', fill);
        if (ratio < 4.5) failures.push(`${name}: white on ${fill} is ${ratio.toFixed(2)}:1`);
      }
    }
  }
  assert.deepEqual(failures, []);
  assert.ok(storeButtons >= 5, `expected 5 white-on-color download buttons, found ${storeButtons}`);
});

// The homepage's closing button is inverted: dark text on white, sitting on the pink band.
test('the inverted download button is readable', () => {
  const [, page] = pages.find(([name]) => name === 'index.html');
  const tag = page.match(/<a [^>]*apps\.apple\.com\/app\/health4ai\/[^>]*class="on-pink[^>]*>/)?.[0];
  assert.ok(tag, 'the closing download button is rendered');
  const [, fill, text] = tag.match(/background:(#[0-9a-f]{6});color:(#[0-9a-f]{6})/);
  assert.ok(contrast(fill, text) >= 4.5);
});

// The MCP server exits unless HEALTHKIT_USER_ID is a UUID, so a sample value that looks usable
// but is not one gives the reader a server that never starts. Samples must be <placeholders>.
test('sample MCP configs never show a fake user ID that looks usable', () => {
  let checked = 0;
  for (const [name, page] of pages) {
    const text = page.replace(/<[^>]*>/g, '').replace(/&quot;|&#34;/g, '"').replace(/&lt;|&#60;|&#x3C;/gi, '<').replace(/&#39;|&#x27;|&apos;/gi, "'");
    // Matches the JSON configs and the `claude mcp add -e` commands.
    for (const [, value] of text.matchAll(/HEALTHKIT_USER_ID(?:":\s*"|=')([^"']*)["']/g)) {
      checked += 1;
      assert.match(value, /^</, `${name} shows HEALTHKIT_USER_ID "${value}"`);
    }
  }
  assert.ok(checked >= 5, `expected sample configs, found ${checked}`);
});
