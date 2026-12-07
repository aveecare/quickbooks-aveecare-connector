// Send tab logic, run in a sandbox with a stub DOM: `node --test ui/tests/`.
// Covers the round protocols the server now speaks (rounds: true, remaining…),
// and the one-press server runs (startPayrollRunInBackground / startInvoiceRunInBackground).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, '..', 'send.js'), 'utf8');

function node(tag, cls, text) {
  const n = {
    tag, className: cls || '', textContent: text || '', children: [], dataset: {}, listeners: {}, disabled: false, title: '',
    append(...c) { this.children.push(...c); },
    prepend(...c) { this.children.unshift(...c); },
    replaceChildren(...c) { this.children = [...c]; },
    addEventListener(k, fn) { this.listeners[k] = fn; },
    removeAttribute() {},
    click() { return this.listeners.click?.(); },
  };
  return n;
}
const textOf = (n) => (typeof n === 'string' ? n : [n.textContent, ...(n.children || []).map(textOf)].join(' '));
const find = (n, pred) => {
  if (!n || typeof n === 'string') return null;
  if (pred(n)) return n;
  for (const c of n.children || []) { const f = find(c, pred); if (f) return f; }
  return null;
};

function sandbox(answer) {
  const els = {};
  const calls = [];
  const ctx = {
    console,
    calls,
    document: { addEventListener() {}, querySelector: () => node('div') },
    listen: () => {},
    els,
    // Short waits (a poll between reads) resolve at once; the live panel's 4 s timer never fires.
    setTimeout: (fn, ms) => { if ((ms || 0) <= 2000) queueMicrotask(fn); return 0; },
    clearTimeout: () => {},
    $: (id) => (els[id] ||= node('div')),
    el: node,
    plural: (n, one, many) => `${n} ${n === 1 ? one : many}`,
    money: (c) => `$${(c / 100).toFixed(2)}`,
    hours: (m) => `${(m / 60).toFixed(2)} h`,
    state: { quickbooks: { state: 'ready' } },
    refreshQuickBooks: async () => {},
    showTab: (t) => calls.push(['showTab', t]),
    startSync: () => calls.push(['startSync']),
    showToastError: () => {},
    pollLiveSoon: () => {},
    localStorage: { getItem: () => null, setItem: () => {} },
    crypto: { randomUUID: () => 'uuid-1' },
    invoke: async (cmd, args) => {
      calls.push([args.api, args.operation, JSON.parse(JSON.stringify(args.input ?? {}))]);
      return answer(args.api, args.operation, args.input);
    },
  };
  // send.js reads waitForServerRun from live.js; load the real one too.
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(here, '..', 'live.js'), 'utf8'), ctx);
  vm.runInContext(source, ctx);
  return ctx;
}

test('Send hours only finishes every round, naming only the remaining visits and the first receipt', async () => {
  const rounds = [
    { queued: 300, remainingVisitIds: ['a', 'b', 'c'], runRecordId: 'rec-9' },
    { queued: 2, remainingVisitIds: ['c'] },
    { queued: 1 },
  ];
  const ctx = sandbox((api, op) => (op === 'queueVisitsForQuickBooksDesktop' ? rounds.shift() : {}));
  const res = await vm.runInContext(`queueHoursInRounds({ periodStart: '2026-11-08', periodEnd: '2026-11-21' })`, ctx);
  assert.equal(res.queued, 303);
  const sends = ctx.calls.filter((c) => c[1] === 'queueVisitsForQuickBooksDesktop').map((c) => c[2]);
  assert.equal(sends.length, 3);
  assert.equal(sends[0].rounds, true);
  assert.equal(sends[0].periodStart, '2026-11-08');
  assert.deepEqual(sends[1], { visitIds: ['a', 'b', 'c'], rounds: true, continueRecordId: 'rec-9' });
  assert.deepEqual(sends[2], { visitIds: ['c'], rounds: true, continueRecordId: 'rec-9' });
});

test('Send hours only stops with a plain sentence when a round makes no progress', async () => {
  const rounds = [{ queued: 5, remainingVisitIds: ['a'] }, { queued: 0, remainingVisitIds: ['a'] }];
  const ctx = sandbox(() => rounds.shift());
  await assert.rejects(vm.runInContext(`queueHoursInRounds({ visitIds: ['x'] })`, ctx), /stopped making progress with 1 visit left\. 5 items were queued/);
});

test('Run payroll and send starts a server run with the QuickBooks choice, follows it, then syncs', async () => {
  const reads = [
    { jobId: 'job-1', state: 'running', done: 10, total: null, message: null, problems: [] },
    { jobId: 'job-1', state: 'done', done: 49, total: null, message: 'Payroll ran and 283 visits were queued for QuickBooks Desktop.', problems: [{ name: 'v9', reason: 'NO_RATE' }] },
  ];
  const ctx = sandbox((api, op) => {
    if (op === 'startPayrollRunInBackground') return { jobId: 'job-1' };
    if (op === 'getBackgroundRun') return reads.shift();
    return {};
  });
  vm.runInContext(`pay.range = { start: '2026-11-08', end: '2026-11-21' }`, ctx);
  const btn = node('button');
  await vm.runInContext(`runPayrollAndSend(['warned once'], __btn)`, Object.assign(ctx, { __btn: btn }));
  const start = ctx.calls.find((c) => c[1] === 'startPayrollRunInBackground');
  assert.deepEqual(start[2], { periodStart: '2026-11-08', periodEnd: '2026-11-21', sendToQuickBooksDesktop: true, acknowledgedWarnings: ['warned once'] });
  assert.ok(ctx.calls.some((c) => c[0] === 'startSync'), 'the sync starts when the run is done');
  const area = ctx.els['pay-review'];
  assert.match(textOf(area), /v9: NO_RATE/);
  assert.match(textOf(area), /283 visits were queued/);
  assert.equal(btn.disabled, false);
});

test('a canceled server run says what is kept and never syncs', async () => {
  const ctx = sandbox((api, op) => {
    if (op === 'startInvoiceRunInBackground') return { jobId: 'job-2' };
    if (op === 'getBackgroundRun') return { jobId: 'job-2', state: 'canceled', done: 3, total: 28, problems: [] };
    return {};
  });
  vm.runInContext(`inv.range = { start: '2026-11-08', end: '2026-11-21' }`, ctx);
  await vm.runInContext(`createAndSendInvoices([{ patientId: 'p1', patientName: 'Iris' }, { patientId: 'p2', patientName: 'Esther' }], __btn)`, Object.assign(ctx, { __btn: node('button') }));
  const start = ctx.calls.find((c) => c[1] === 'startInvoiceRunInBackground');
  assert.deepEqual(start[2].patientIds, ['p1', 'p2']);
  assert.equal(start[2].sendToQuickBooksDesktop, true);
  assert.deepEqual(start[2].names, { p1: 'Iris', p2: 'Esther' });
  assert.ok(!ctx.calls.some((c) => c[0] === 'startSync'));
  assert.match(textOf(ctx.els['inv-review']), /Stopped\. Invoices already made are kept/);
});

test('a run another computer started is reported, not shown as this one', async () => {
  const ctx = sandbox((api, op) => {
    if (op === 'startInvoiceRunInBackground') return { jobId: 'job-3' };
    if (op === 'getBackgroundRun') return { jobId: 'job-other', state: 'running' };
    return {};
  });
  vm.runInContext(`inv.range = { start: '2026-11-08', end: '2026-11-21' }`, ctx);
  await vm.runInContext(`createAndSendInvoices([{ patientId: 'p1', patientName: 'Iris' }], __btn)`, Object.assign(ctx, { __btn: node('button') }));
  assert.match(textOf(ctx.els['inv-review']), /Another run started in AveeCare/);
});

test('Send to QuickBooks for invoices finishes every round', async () => {
  const rounds = [
    { queued: 20, remainingInvoiceIds: ['i21', 'i22'] },
    { queued: 2 },
  ];
  const ctx = sandbox((api, op) => (op === 'qbd-queue-invoices' ? rounds.shift() : {}));
  await vm.runInContext(`sendInvoices(['i1','i2'], [], __btn)`, Object.assign(ctx, { __btn: node('button') }));
  const sends = ctx.calls.filter((c) => c[1] === 'qbd-queue-invoices').map((c) => c[2]);
  assert.equal(sends.length, 2);
  assert.equal(sends[0].rounds, true);
  assert.deepEqual(sends[1], { invoiceIds: ['i21', 'i22'], rounds: true });
  assert.match(textOf(ctx.els['inv-review']), /22 invoices queued/);
});
test('a server run whose heartbeat stopped hands the buttons back with a sentence instead of polling forever', async () => {
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  let reads = 0;
  const ctx = sandbox((api, op) => {
    if (op === 'startPayrollRunInBackground') return { jobId: 'job-3' };
    if (op === 'getBackgroundRun') { reads += 1; return { jobId: 'job-3', state: 'running', done: 5, total: null, heartbeatAt: old, startedAt: old, problems: [] }; }
    return {};
  });
  vm.runInContext(`pay.range = { start: '2026-11-08', end: '2026-11-21' }`, ctx);
  const btn = node('button');
  await vm.runInContext(`runPayrollAndSend([], __btn)`, Object.assign(ctx, { __btn: btn }));
  assert.equal(reads, 1, 'one read of a silent run is enough');
  assert.match(textOf(ctx.els['pay-review']), /stopped answering/);
  assert.ok(!ctx.calls.some((c) => c[0] === 'startSync'), 'a stalled run never starts a sync');
  assert.equal(btn.disabled, false);
  assert.equal(vm.runInContext('pay.busy', ctx), false);
});

test('a payroll review has Cancel beside its send buttons, and Cancel closes it with nothing sent', async () => {
  const ctx = sandbox((api, op) => {
    if (op === 'validateQuickBooksDesktopRun') return { total: 2, ready: 2, blocked: 0, readyVisitIds: ['v1', 'v2'] };
    if (op === 'previewQuickBooksDesktopTimesheet') return { lineCount: 2, employees: [] };
    return {};
  });
  ctx.setInterval = () => 0;
  ctx.clearInterval = () => {};
  ctx.els['pay-start'] = Object.assign(node('input'), { value: '2026-11-08' });
  ctx.els['pay-end'] = Object.assign(node('input'), { value: '2026-11-21' });
  await vm.runInContext('reviewPayroll()', ctx);
  const area = ctx.els['pay-review'];
  const cancel = find(area, (n) => n.tag === 'button' && n.textContent === 'Cancel');
  assert.ok(cancel, 'Cancel button');
  assert.ok(find(area, (n) => n.textContent === 'Run payroll and send'));
  cancel.click();
  assert.equal(area.children.length, 0);
  assert.equal(ctx.calls.filter((c) => /startPayrollRun|queueQuickBooksDesktop/.test(c[1] || '')).length, 0);
});

test('Match payroll copies the payroll dates into Invoices, and shows only when they differ', () => {
  const ctx = sandbox(() => ({}));
  const input = (v) => Object.assign(node('input'), { value: v, dispatchEvent() {} });
  Object.assign(ctx.els, { 'pay-start': input('2026-11-08'), 'pay-end': input('2026-11-21'), 'inv-start': input('2026-11-01'), 'inv-end': input('2026-11-14') });
  ctx.Event = class { constructor(t) { this.type = t; } };
  vm.runInContext('renderMatchLinks()', ctx);
  const link = find(ctx.els['inv-match'], (n) => n.className === 'match-link');
  assert.match(textOf(link), /Match payroll/);
  link.click();
  assert.equal(ctx.els['inv-start'].value, '2026-11-08');
  assert.equal(ctx.els['inv-end'].value, '2026-11-21');
  vm.runInContext('renderMatchLinks()', ctx);
  assert.equal(ctx.els['inv-match'].children.length, 0);
  assert.equal(ctx.els['pay-match'].children.length, 0);
});

test('Remove them answers at once with a count, before the server has queued anything', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const ctx = sandbox(async (api, op) => {
    if (op === 'queueQuickBooksDesktopChanges') { await gate; return { jobId: 'j', queued: [{}, {}], refused: [], remaining: [] }; }
    return { batches: [], changes: [] };
  });
  const area = node('div');
  const btn = node('button');
  const records = [{ recordType: 'visit', recordId: 'a', label: 'A' }, { recordType: 'visit', recordId: 'b', label: 'B' }];
  ctx.__args = { batch: { kind: 'payroll' }, records, area, btn };
  const done = vm.runInContext('removeRecords(__args.batch, __args.records, "delete", __args.btn, __args.area)', ctx);
  assert.match(textOf(area), /Removing 2 records: 0 of 2 queued/);
  assert.equal(btn.disabled, true);
  release();
  await done;
});

test('the "queued, syncing now" note goes away once the sync finishes', async () => {
  const ctx = sandbox(() => ({ batches: [], changes: [] }));
  let onFinished;
  ctx.listen = (name, fn) => { if (name === 'sync-finished') onFinished = fn; };
  vm.runInContext('initSendTab()', ctx);
  await vm.runInContext('syncAfterQueue($("pay-review"), "Payroll ran and 324 visits were queued.")', ctx);
  const area = ctx.els['pay-review'];
  assert.match(textOf(area), /Syncing now/);
  // The stub nodes are always "connected".
  for (const c of area.children) c.isConnected = true;
  onFinished();
  assert.equal(area.children.length, 0);
});
