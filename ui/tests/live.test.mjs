// The live status card on the Connector's Sync tab (ui/live.js renderLive).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

function node(tag, cls, text) {
  return {
    tag, className: cls || '', textContent: text || '', children: [], dataset: {}, listeners: {}, hidden: false,
    append(...c) { this.children.push(...c); },
    replaceChildren(...c) { this.children = [...c]; },
    addEventListener(k, fn) { this.listeners[k] = fn; },
  };
}
const textOf = (n) => (typeof n === 'string' ? n : [n.textContent, ...(n.children || []).map(textOf)].join(' '));

function render(data) {
  const area = node('div');
  const ctx = { console, $: () => area, el: node, invoke: async () => ({}), setTimeout: () => 0, clearTimeout: () => {} };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(here, '..', 'live.js'), 'utf8'), ctx);
  ctx.__data = data;
  vm.runInContext('live.signedIn = true; live.data = __data; renderLive();', ctx);
  return area;
}

const now = '2026-12-07T08:00:00.000Z';

test('Idle (connected, nothing waiting, not paused): no card at all, not a standing "Nothing waiting" line', () => {
  const area = render({ now, connected: true, visitsWaiting: 0, changesWaiting: {} });
  assert.equal(area.hidden, true);
  assert.equal(area.children.length, 0);
  assert.doesNotMatch(textOf(area), /Nothing waiting/);
});

test('Work waiting: the card says what waits and offers Pause sending', () => {
  const area = render({ now, connected: true, visitsWaiting: 12, changesWaiting: { removals: 3 } });
  assert.equal(area.hidden, false);
  const t = textOf(area);
  assert.match(t, /12 visits waiting to send/);
  assert.match(t, /3 removals waiting/);
  assert.match(t, /Pause sending/);
  assert.doesNotMatch(t, /Resume sending/);
});

test('Paused with nothing waiting: the paused notice stays, with Resume on it', () => {
  const area = render({ now, connected: true, visitsWaiting: 0, changesWaiting: {}, pausedAt: '2026-12-07T07:50:00.000Z' });
  assert.equal(area.hidden, false);
  const t = textOf(area);
  assert.match(t, /Sending to QuickBooks is paused \(since 10 min ago\)/);
  assert.match(t, /Resume sending/);
  assert.doesNotMatch(t, /Pause sending/);
});
