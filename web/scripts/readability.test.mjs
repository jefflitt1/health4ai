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

const luminance = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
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

// The MCP server exits unless HEALTHKIT_USER_ID is a UUID, so a sample value that looks usable
// but is not one gives the reader a server that never starts. Samples must be <placeholders>.
test('sample MCP configs never show a fake user ID that looks usable', () => {
  let checked = 0;
  for (const [name, page] of pages) {
    const text = page.replace(/<[^>]*>/g, '').replace(/&quot;|&#34;/g, '"').replace(/&lt;|&#60;|&#x3C;/gi, '<');
    for (const [, value] of text.matchAll(/"HEALTHKIT_USER_ID":\s*"([^"]*)"/g)) {
      checked += 1;
      assert.match(value, /^</, `${name} shows HEALTHKIT_USER_ID "${value}"`);
    }
  }
  assert.ok(checked >= 5, `expected sample configs, found ${checked}`);
});
