import test from 'node:test';
import assert from 'node:assert/strict';
import { loadVendors } from '../src/lib/consent.mjs';

const guide = '/blog/apple-health-export-only-30-days-ios-27/';

function render(pathname, granted = true) {
  const events = [], clicks = [];
  const win = { location: { origin: 'https://health4.ai', pathname } };
  const doc = {
    createElement: () => ({}),
    getElementsByTagName: () => [{ parentNode: { insertBefore() {} } }],
    querySelectorAll(selector) {
      assert.equal(selector, 'article a[href="/setup/"]');
      return [1, 2].map(() => ({ addEventListener(type, listener) {
        assert.equal(type, 'click');
        clicks.push(listener);
      } }));
    },
  };
  const config = { posthog: { key: 'fake', host: 'https://example.invalid' } };
  loadVendors(config, win, doc, () => granted);
  const options = win.posthog?._i[0][1];
  options?.loaded({ register() {}, capture: (...args) => events.push(args) });
  return { events, clicks, withdraw() { granted = false; }, options };
}

test('only consented setup links inside the export guide send a fixed event', () => {
  const page = render(guide);
  assert.equal(page.clicks.length, 2);
  assert.deepEqual(page.events, [['$pageview']]);
  page.clicks[0]({ defaultPrevented: true });
  page.clicks[1]({});
  assert.deepEqual(page.events.slice(1), [
    ['guide_setup_click', {}, { transport: 'sendBeacon', send_instantly: true }],
  ]);
  page.withdraw();
  page.clicks[0]({});
  assert.equal(page.events.length, 2);
  assert.equal(page.options.before_send({ properties: {} }), null);
  assert.equal(render(guide, false).clicks.length, 0);
  assert.equal(render('/setup/').clicks.length, 0);
});
