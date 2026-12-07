// Send tab: run payroll and billing from the Connector.
//
// Nothing here decides what is sent. Every number comes from the same AveeCare
// operations the web app's Payroll and Billing pages call (aveecare_call in
// src-tauri/src/lib.rs, aveecare.rs): the review is the server's dry run of
// the very send that follows, and the server applies every rule the web page
// does. This file only asks, shows the answer and passes the choice back.
'use strict';

const aveecare = (api, operation, input) => invoke('aveecare_call', { api, operation, input: input || {} });

const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Last week, Sunday through Saturday: the first-time default. */
function lastWeek() {
  const now = new Date();
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() - now.getDay() - 1);
  const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - 6);
  return { start: ymd(start), end: ymd(end) };
}

function rememberedRange(key) {
  try {
    const r = JSON.parse(localStorage.getItem(key) || 'null');
    if (r && /^\d{4}-\d{2}-\d{2}$/.test(r.start) && /^\d{4}-\d{2}-\d{2}$/.test(r.end)) return r;
  } catch { /* ignore */ }
  return lastWeek();
}

const shortDate = (s) => new Date(`${s}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

function readRange(prefix) {
  const start = $(`${prefix}-start`).value;
  const end = $(`${prefix}-end`).value;
  if (!start || !end) return { error: 'Pick both dates first.' };
  if (start > end) return { error: 'That range ends before it starts.' };
  return { start, end };
}

const errText = (e) => e?.message || String(e);

function callout(kind, text) {
  const c = el('div', `callout ${kind}`);
  if (Array.isArray(text)) {
    const ul = el('ul', 'plain-list');
    for (const t of text) ul.append(el('li', null, t));
    c.append(ul);
  } else {
    c.append(el('p', null, text));
  }
  return c;
}

function fixLink(label, path) {
  const b = el('button', 'link', label);
  b.type = 'button';
  b.addEventListener('click', () => invoke('open_in_aveecare', { path }).catch(showToastError));
  return b;
}

/**
 * Notes that only matter until the next sync ends ("queued, going over at the
 * next sync"). Once a sync finishes they are stale, so they go (Cal,
 * 2026-12-07: they sat there for good after everything had landed).
 */
const clearOnSyncFinished = new Set();

function noteUntilSynced(area, node) {
  area.replaceChildren(node);
  clearOnSyncFinished.add({ area, node });
}

/** After queueing: sync now if QuickBooks can take it, or say how. */
async function syncAfterQueue(area, queuedSentence) {
  await refreshQuickBooks();
  const qb = state.quickbooks?.state;
  if (qb === 'ready' || qb === 'emulator') {
    // The review card would still say "not in QuickBooks yet" with a Send button.
    noteUntilSynced(area, callout('ok', `${queuedSentence} Syncing now; the Sync tab shows what landed.`));
    showTab('sync');
    startSync();
    return;
  }
  noteUntilSynced(area, callout('ok', `${queuedSentence} ${state.quickbooks?.title || ''} Open QuickBooks, then press Sync now.`.trim()));
}

/** "Checking with AveeCare…" that says what it is on and for how long, with a way out. */
function checkingLine(area, onCancel) {
  const row = el('div', 'checking');
  const text = el('span', 'muted small', 'Checking with AveeCare…');
  const cancel = el('button', 'link small', 'Cancel');
  cancel.type = 'button';
  cancel.dataset.analyticsId = 'qbc-check-cancel';
  cancel.addEventListener('click', onCancel);
  row.append(el('span', 'spinner'), text, cancel);
  area.replaceChildren(row);
  const started = Date.now();
  let what = 'Checking with AveeCare';
  const tick = () => {
    const s = Math.round((Date.now() - started) / 1000);
    text.textContent = `${what}…${s >= 2 ? ` ${s} s` : ''}`;
  };
  const timer = setInterval(tick, 1000);
  return {
    step(words) { what = words; tick(); },
    done() { clearInterval(timer); },
  };
}

/** Each press gets a number; a canceled or superseded check drops its answer. */
const checkSeq = { pay: 0, inv: 0 };

function cancelButton(onCancel, id) {
  const b = el('button', 'btn quiet', 'Cancel');
  b.type = 'button';
  b.dataset.analyticsId = id;
  b.title = 'Closes this review. Nothing has been sent.';
  b.addEventListener('click', onCancel);
  return b;
}

// ---------- payroll ----------

/** The web Payroll page's warnings, in short (app-pages/payroll.tsx describeQbDesktopBlockers). */
function payrollWarnings(check) {
  const out = [];
  const visits = (n) => plural(n, 'visit', 'visits');
  for (const c of (check.unmappedCaregivers || []).slice(0, 6)) out.push(`${c.name} is not matched to anyone in your QuickBooks employee list (${visits(c.visits)}).`);
  if ((check.unmappedCaregivers || []).length > 6) out.push(`…and ${check.unmappedCaregivers.length - 6} more caregivers who are not matched yet.`);
  for (const a of check.unmappedArchetypes || []) out.push(`No QuickBooks payroll item is set for ${a.archetype === 'PerVisit' ? 'per-visit / flat rate' : String(a.archetype).toLowerCase()} visits (${visits(a.visits)}).`);
  for (const r of check.unmappedRateCodes || []) out.push(`"${r.rateCode}" has no QuickBooks payroll item behind it (${visits(r.visits)}).`);
  for (const m of check.missingEmployeeRates || []) out.push(`${m.name} has no pay rate for "${m.item}" in QuickBooks, so these hours would be worth $0.00 (${visits(m.visits)}).`);
  for (const t of check.timeTrackingUnset || []) out.push(`QuickBooks will not accept hours for ${t.name} until "Use time data to create paychecks" is on in their Payroll Info (${visits(t.visits)}).`);
  for (const m of check.missingItems || []) out.push(`"${m.item}" is not a payroll item in your QuickBooks file (${visits(m.visits)}).`);
  if (check.orphanedVisits > 0) out.push(`${visits(check.orphanedVisits)} belong to caregivers no longer on your roster.`);
  if (check.zeroDuration > 0) out.push(`${visits(check.zeroDuration)} have no recorded time.`);
  for (const m of (check.rateMismatches || []).slice(0, 6)) out.push(`${m.name}, "${m.item}": AveeCare rate ${money(m.aveeCents)}, QuickBooks item rate ${money(m.qbCents)}.`);
  if (check.driveTimeVisitsUnmapped > 0) out.push(`${visits(check.driveTimeVisitsUnmapped)} have paid drive time but no QuickBooks payroll item for drive time, so that time will not be sent.`);
  for (const t of check.travelRatesMissing || []) out.push(`${t.name} has no rate on "${t.item}" in QuickBooks, so their drive time would arrive worth $0.00.`);
  return out;
}

const pay = { range: null, check: null, preview: null, includeAll: false, busy: false };

function paySelection() {
  const base = { periodStart: pay.range.start, periodEnd: pay.range.end };
  const c = pay.check;
  // Nothing held back: the period itself, exactly as the Payroll page sends it.
  if (!c || !(c.blocked > 0)) return base;
  const ids = pay.includeAll ? (c.allPayableVisitIds?.length ? c.allPayableVisitIds : c.readyVisitIds) : c.readyVisitIds;
  return { ...base, visitIds: ids || [] };
}

async function reviewPayroll() {
  const r = readRange('pay');
  const area = $('pay-review');
  if (r.error) { area.replaceChildren(callout('bad', r.error)); return; }
  pay.range = r;
  pay.includeAll = false;
  localStorage.setItem('qbc.payRange', JSON.stringify(r));
  const seq = ++checkSeq.pay;
  const stale = () => seq !== checkSeq.pay;
  const line = checkingLine(area, () => { checkSeq.pay += 1; line.done(); pay.check = null; area.replaceChildren(); $('pay-check').disabled = false; });
  $('pay-check').disabled = true;
  try {
    line.step(`Checking ${shortDate(r.start)} – ${shortDate(r.end)} against your QuickBooks lists`);
    const check = await aveecare('payroll', 'validateQuickBooksDesktopRun', { periodStart: r.start, periodEnd: r.end });
    if (stale()) return;
    pay.check = check;
    line.step(check?.total ? `Working out the hours for ${plural(check.total, 'visit', 'visits')}` : 'Working out the hours');
    const preview = await aveecare('payroll', 'previewQuickBooksDesktopTimesheet', paySelection());
    if (stale()) return;
    pay.preview = preview;
    line.done();
    renderPayroll();
  } catch (e) {
    if (stale()) return;
    line.done();
    area.replaceChildren(callout('bad', errText(e)));
  } finally {
    if (!stale()) $('pay-check').disabled = false;
  }
}

function closePayrollReview() {
  checkSeq.pay += 1;
  pay.check = null;
  pay.preview = null;
  $('pay-review').replaceChildren();
  $('pay-check').disabled = false;
}

async function previewPayroll() {
  pay.preview = await aveecare('payroll', 'previewQuickBooksDesktopTimesheet', paySelection());
  renderPayroll();
}

function renderPayroll() {
  const area = $('pay-review');
  const c = pay.check || {};
  const p = pay.preview || { employees: [] };
  const employees = p.employees || [];
  const nodes = [];
  const worked = employees.reduce((n, e) => n + (e.workedMinutes || 0), 0);
  const lines = p.lineCount || 0;

  if (lines === 0) {
    nodes.push(callout('ok', `Nothing to send for ${shortDate(pay.range.start)} to ${shortDate(pay.range.end)}. Every payable visit in it is already in QuickBooks or waiting to go.`));
  } else {
    nodes.push(el('p', 'review-head', `${plural(employees.length, 'employee', 'employees')} · ${hours(worked)} · ${plural(lines, 'timesheet line', 'timesheet lines')}`));
    const table = el('table', 'review-table');
    const head = el('tr');
    for (const h of ['Employee', 'Hours', 'Overtime', 'Drive time']) head.append(el('th', null, h));
    table.append(head);
    for (const e of employees) {
      const tr = el('tr');
      tr.append(el('td', null, e.employeeName));
      tr.append(el('td', 'num', hours(e.workedMinutes || 0)));
      const ot = (e.overtimeMinutes || 0) + (e.doubleOvertimeMinutes || 0);
      tr.append(el('td', 'num', ot ? hours(ot) : '–'));
      tr.append(el('td', 'num', e.driveMinutes ? hours(e.driveMinutes) : '–'));
      table.append(tr);
    }
    nodes.push(table);
    if (employees.some((e) => (e.lines || []).some((l) => l.alreadyQueued))) {
      nodes.push(el('p', 'muted small', 'Includes hours already waiting from an earlier send; they go in the same sync.'));
    }
  }

  const warnings = payrollWarnings(c);
  if (c.blocked > 0) {
    nodes.push(el('p', 'review-sub', `${c.ready} of ${c.total} visits are ready; ${plural(c.blocked, 'visit needs', 'visits need')} attention`));
  }
  if (warnings.length) {
    const box = callout('warn', warnings);
    const actions = el('div', 'callout-actions');
    actions.append(fixLink('Fix in AveeCare', '/settings?setting=quickbooks'));
    box.append(actions);
    nodes.push(box);
  }
  if (c.blocked > 0) {
    const label = el('label', 'check-row');
    const box = el('input');
    box.type = 'checkbox';
    box.checked = pay.includeAll;
    box.dataset.analyticsId = 'qbc-pay-include-warned';
    box.addEventListener('change', async () => {
      pay.includeAll = box.checked;
      box.disabled = true;
      try { await previewPayroll(); } catch (e) { area.replaceChildren(callout('bad', errText(e))); }
    });
    label.append(box, el('span', null, `Also send the ${plural(c.blocked, 'visit', 'visits')} with warnings`));
    nodes.push(label);
  }

  if (lines > 0) {
    const row = el('div', 'send-actions');
    const run = el('button', 'btn primary', 'Run payroll and send');
    run.dataset.analyticsId = 'qbc-pay-run-send';
    run.title = 'Runs payroll for this period in AveeCare, then sends its hours to QuickBooks. It keeps going in AveeCare even if you close this window.';
    run.addEventListener('click', () => runPayrollAndSend(warnings, run));
    const send = el('button', 'btn', 'Send hours only');
    send.dataset.analyticsId = 'qbc-pay-send';
    send.title = 'Sends the hours without running payroll in AveeCare (use this when payroll already ran).';
    send.addEventListener('click', () => sendPayroll(warnings, send));
    row.append(run, send, cancelButton(closePayrollReview, 'qbc-pay-cancel'));
    nodes.push(row);
  }
  area.replaceChildren(...nodes);
}

/** Show a server run's progress in the review area until it ends. */
async function followServerRun(api, jobId, area, unitWord) {
  const line = el('p', 'muted small', 'Started in AveeCare…');
  const bar = el('progress');
  bar.max = 1;
  bar.removeAttribute('value');
  area.replaceChildren(bar, line);
  return waitForServerRun(api, jobId, (run, err) => {
    if (err) { line.textContent = 'Lost touch with AveeCare for a moment; the run keeps going there. Retrying…'; return; }
    if (!run) return;
    if (run.total) { bar.max = run.total; bar.value = run.done || 0; }
    const count = run.total ? `(${run.done || 0} of ${run.total} ${unitWord})` : run.done ? `(${run.done} ${unitWord} so far)` : '';
    line.textContent = `${run.message || 'Working…'} ${count}`.trim();
  });
}

function runProblems(run) {
  return (run?.problems || []).slice(0, 12).map((p) => (p.name ? `${p.name}: ${p.reason}` : p.reason));
}

async function runPayrollAndSend(warnings, btn) {
  if (pay.busy) return;
  pay.busy = true;
  btn.disabled = true;
  const area = $('pay-review');
  try {
    const started = await aveecare('payroll', 'startPayrollRunInBackground', {
      periodStart: pay.range.start, periodEnd: pay.range.end, sendToQuickBooksDesktop: true, acknowledgedWarnings: warnings,
    });
    const run = await followServerRun('payroll', started.jobId, area, 'caregivers');
    pay.check = null;
    pay.preview = null;
    if (run.superseded) { area.replaceChildren(callout('warn', 'Another run started in AveeCare. See the status panel above.')); return; }
    const problems = runProblems(run);
    if (run.state === 'done') {
      await syncAfterQueue(area, run.message || 'Payroll ran and its hours were queued.');
      if (problems.length) area.prepend(callout('warn', problems));
      return;
    }
    const head = run.state === 'canceled' ? 'Stopped. What finished is kept in AveeCare.' : (run.message || 'The run stopped.');
    area.replaceChildren(callout(run.state === 'canceled' ? 'warn' : 'bad', [head, ...problems]));
  } catch (e) {
    area.replaceChildren(callout('bad', errText(e)));
  } finally {
    pay.busy = false;
    btn.disabled = false;
  }
}

async function sendPayroll(warnings, btn) {
  if (pay.busy) return;
  pay.busy = true;
  btn.disabled = true;
  const area = $('pay-review');
  try {
    const sel = paySelection();
    const res = await queueHoursInRounds({
      ...sel,
      acknowledgedWarnings: warnings,
      choiceNote: pay.check?.blocked > 0
        ? (pay.includeAll ? `Sent all from the Connector despite ${pay.check.blocked} with warnings` : `Sent the ${pay.check.ready} ready from the Connector`)
        : 'Sent from the Connector',
    });
    const n = (res?.queued || 0) + (res?.blocksQueued || 0);
    pay.check = null;
    pay.preview = null;
    if (n === 0) {
      area.replaceChildren(callout('ok', 'Nothing new was queued: those hours are already in QuickBooks or waiting to go. Press Sync now to send anything waiting.'));
      return;
    }
    await syncAfterQueue(area, `${plural(n, 'item', 'items')} queued for QuickBooks.`);
  } catch (e) {
    area.replaceChildren(callout('bad', errText(e)));
  } finally {
    pay.busy = false;
    btn.disabled = false;
  }
}

/**
 * queueVisitsForQuickBooksDesktop finishes in rounds: each round stamps until
 * its deadline and hands back the visits it never tried; later rounds name only
 * those and add to round one's receipt (api.ts queueVisitsForQuickBooksDesktop).
 */
async function queueHoursInRounds(first) {
  let res = await aveecare('payroll', 'queueVisitsForQuickBooksDesktop', { ...first, rounds: true });
  let queued = res?.queued || 0;
  const blocksQueued = res?.blocksQueued || 0;
  const recordId = res?.runRecordId;
  let left = res?.remainingVisitIds || [];
  for (let i = 0; left.length && i < 200; i += 1) {
    res = await aveecare('payroll', 'queueVisitsForQuickBooksDesktop', { visitIds: left, rounds: true, ...(recordId ? { continueRecordId: recordId } : {}) });
    queued += res?.queued || 0;
    const next = res?.remainingVisitIds || [];
    if (next.length >= left.length) throw new Error(`Sending stopped making progress with ${plural(next.length, 'visit', 'visits')} left. ${plural(queued, 'item was', 'items were')} queued; send again for the rest.`);
    left = next;
  }
  return { queued, blocksQueued };
}

// ---------- invoices ----------

const inv = { range: null, preview: null, created: null, validation: null, includeAll: false, busy: false };

async function reviewInvoices() {
  const r = readRange('inv');
  const area = $('inv-review');
  if (r.error) { area.replaceChildren(callout('bad', r.error)); return; }
  inv.range = r;
  inv.created = null;
  localStorage.setItem('qbc.invRange', JSON.stringify(r));
  const seq = ++checkSeq.inv;
  const stale = () => seq !== checkSeq.inv;
  const line = checkingLine(area, () => { checkSeq.inv += 1; line.done(); area.replaceChildren(); $('inv-check').disabled = false; });
  line.step(`Working out invoices for ${shortDate(r.start)} – ${shortDate(r.end)}`);
  $('inv-check').disabled = true;
  try {
    // dryRun: reviewing never writes anything.
    const preview = await aveecare('billing', 'createInvoicesForRange', { startDate: r.start, endDate: r.end, dryRun: true });
    if (stale()) return;
    inv.preview = preview;
    line.done();
    renderInvoicePreview();
  } catch (e) {
    if (stale()) return;
    line.done();
    area.replaceChildren(callout('bad', errText(e)));
  } finally {
    if (!stale()) $('inv-check').disabled = false;
  }
}

function closeInvoiceReview() {
  checkSeq.inv += 1;
  inv.preview = null;
  $('inv-review').replaceChildren();
  $('inv-check').disabled = false;
}

const billable = (c) => !c.error && (c.visitCount || 0) > 0;

function renderInvoicePreview() {
  const area = $('inv-review');
  const p = inv.preview || { clients: [] };
  const clients = (p.clients || []).filter(billable);
  const nodes = [];
  if (!clients.length) {
    nodes.push(callout('ok', `No visits are ready to invoice from ${shortDate(inv.range.start)} to ${shortDate(inv.range.end)}.`));
  } else {
    const total = clients.reduce((n, c) => n + (c.totalCents || 0), 0);
    const visits = clients.reduce((n, c) => n + (c.visitCount || 0), 0);
    nodes.push(el('p', 'review-head', `${plural(clients.length, 'invoice', 'invoices')} · ${plural(visits, 'visit', 'visits')} · ${money(total)}`));
    const table = el('table', 'review-table');
    const head = el('tr');
    for (const h of ['Client', 'Visits', 'Amount']) head.append(el('th', null, h));
    table.append(head);
    for (const c of clients) {
      const tr = el('tr');
      tr.append(el('td', null, c.patientName));
      tr.append(el('td', 'num', String(c.visitCount)));
      tr.append(el('td', 'num', money(c.totalCents || 0)));
      table.append(tr);
    }
    nodes.push(table);
  }
  const w = p.warnings || {};
  const notes = [];
  if (w.noRateVisits) notes.push(`${plural(w.noRateVisits, 'visit has', 'visits have')} no bill rate and will not be invoiced.`);
  if (w.notCompletedVisits) notes.push(`${plural(w.notCompletedVisits, 'visit is', 'visits are')} not completed yet.`);
  if (w.notChargedVisits) notes.push(`${plural(w.notChargedVisits, 'visit is', 'visits are')} marked not to charge.`);
  for (const name of w.payerPlanClients || []) notes.push(`${name} is billed through a payer plan, not here.`);
  for (const c of (p.clients || []).filter((x) => x.error)) notes.push(`${c.patientName}: ${c.error}`);
  if (notes.length) nodes.push(callout('warn', notes));
  if (clients.length) {
    const row = el('div', 'send-actions');
    const all = el('button', 'btn primary', `Create ${plural(clients.length, 'invoice', 'invoices')} and send`);
    all.dataset.analyticsId = 'qbc-inv-create-send';
    all.title = 'Creates the invoices in AveeCare and sends them to QuickBooks. It keeps going in AveeCare even if you close this window.';
    all.addEventListener('click', () => createAndSendInvoices(clients, all));
    const go = el('button', 'btn', 'Create and review first');
    go.dataset.analyticsId = 'qbc-inv-create';
    go.addEventListener('click', () => createInvoices(clients, go));
    row.append(all, go, cancelButton(closeInvoiceReview, 'qbc-inv-cancel'));
    nodes.push(row);
  }
  area.replaceChildren(...nodes);
}

async function createAndSendInvoices(clients, btn) {
  if (inv.busy) return;
  inv.busy = true;
  btn.disabled = true;
  const area = $('inv-review');
  try {
    const names = Object.fromEntries(clients.map((c) => [c.patientId, c.patientName]));
    const started = await aveecare('billing', 'startInvoiceRunInBackground', {
      startDate: inv.range.start, endDate: inv.range.end, patientIds: clients.map((c) => c.patientId), names,
      runId: crypto.randomUUID(), sendToQuickBooksDesktop: true,
    });
    const run = await followServerRun('billing', started.jobId, area, 'clients');
    inv.preview = null;
    if (run.superseded) { area.replaceChildren(callout('warn', 'Another run started in AveeCare. See the status panel above.')); return; }
    const problems = runProblems(run);
    if (run.state === 'done') {
      await syncAfterQueue(area, run.message || 'Invoices made and queued.');
      if (problems.length) area.prepend(callout('warn', problems));
      return;
    }
    const head = run.state === 'canceled' ? 'Stopped. Invoices already made are kept; remove them in Recent sends or undo the run in AveeCare.' : (run.message || 'The run stopped.');
    area.replaceChildren(callout(run.state === 'canceled' ? 'warn' : 'bad', [head, ...problems]));
  } catch (e) {
    area.replaceChildren(callout('bad', errText(e)));
  } finally {
    inv.busy = false;
    btn.disabled = false;
  }
}

async function createInvoices(clients, btn) {
  if (inv.busy) return;
  inv.busy = true;
  btn.disabled = true;
  const area = $('inv-review');
  const progress = el('p', 'muted small', '');
  area.replaceChildren(progress);
  // One client per request (AppSync gives up at 30 seconds), one run id for
  // the lot so the run groups together, and can be undone, in AveeCare.
  const runId = crypto.randomUUID();
  const made = [];
  const failed = [];
  try {
    for (let i = 0; i < clients.length; i += 1) {
      const c = clients[i];
      progress.textContent = `Creating invoices… ${i + 1} of ${clients.length}`;
      try {
        const part = await aveecare('billing', 'createInvoicesForRange', {
          startDate: inv.range.start, endDate: inv.range.end, dryRun: false, patientIds: [c.patientId], runId,
          // The app offers no QuickBooks Online choice, so it never changes the web's remembered one.
          rememberChoice: false,
        });
        for (const r of part?.clients || []) {
          if (r.invoiceId) made.push(r);
          else if (r.error) failed.push(`${r.patientName}: ${r.error}`);
        }
      } catch (e) {
        const m = errText(e);
        if (/may still have done this|did not answer in time/i.test(m)) {
          failed.push(`${c.patientName}: AveeCare did not answer in time. The invoice may exist; check Billing before running again (a visit is never billed twice).`);
        } else {
          failed.push(`${c.patientName}: ${m}`);
        }
      }
    }
    inv.created = { made, failed };
    if (!made.length) {
      area.replaceChildren(callout('bad', failed.length ? failed : ['No invoices were created.']));
      return;
    }
    inv.includeAll = false;
    inv.validation = await aveecare('billing', 'qbd-validate-invoices', { invoiceIds: made.map((m) => m.invoiceId) });
    renderInvoiceSend();
  } catch (e) {
    area.replaceChildren(callout('bad', errText(e)));
  } finally {
    inv.busy = false;
  }
}

function invoiceWarnings(v) {
  const out = [];
  if (v.serviceItemMissing) out.push('QuickBooks needs a service item before it can take an invoice; without one it refuses every line. Pick one in AveeCare under Settings → QuickBooks Desktop.');
  for (const b of v.blockedClients || []) out.push(`${b.name}: ${b.reason}`);
  if (v.unmappedRateCodes > 0) out.push(`${plural(v.unmappedRateCodes, 'rate code has', 'rate codes have')} no QuickBooks item of its own and will book to "${v.serviceItemName || 'the default item'}"${v.unmappedRateCodeNames?.length ? `: ${v.unmappedRateCodeNames.slice(0, 5).join(', ')}` : ''}.`);
  for (const n of v.newCustomers || []) {
    out.push(n.similarTo?.length
      ? `${n.name} will be created as a new QuickBooks customer. Similar names already there: ${n.similarTo.join(', ')}.`
      : `${n.name} will be created as a new QuickBooks customer.`);
  }
  return out;
}

function renderInvoiceSend() {
  const area = $('inv-review');
  const { made, failed } = inv.created;
  const v = inv.validation || {};
  const total = made.reduce((n, m) => n + (m.totalCents || 0), 0);
  const nodes = [callout('ok', `Created ${plural(made.length, 'invoice', 'invoices')} in AveeCare (${money(total)}). They are not in QuickBooks yet.`)];
  if (failed.length) nodes.push(callout('bad', failed));
  const warnings = invoiceWarnings(v);
  if (v.blocked > 0) nodes.push(el('p', 'review-sub', `${v.ready} of ${v.total} invoices are ready; ${plural(v.blocked, 'needs', 'need')} attention`));
  if (warnings.length) {
    const box = callout('warn', warnings);
    const actions = el('div', 'callout-actions');
    actions.append(fixLink('Open Billing in AveeCare', '/billing'));
    box.append(actions);
    nodes.push(box);
  }
  if (v.blocked > 0) {
    const label = el('label', 'check-row');
    const box = el('input');
    box.type = 'checkbox';
    box.dataset.analyticsId = 'qbc-inv-include-warned';
    box.addEventListener('change', () => { inv.includeAll = box.checked; });
    label.append(box, el('span', null, `Also send the ${plural(v.blocked, 'invoice', 'invoices')} with warnings`));
    nodes.push(label);
  }
  const ids = () => (inv.includeAll ? (v.allInvoiceIds || []) : (v.readyInvoiceIds || []));
  const row = el('div', 'send-actions');
  const send = el('button', 'btn primary', 'Send to QuickBooks');
  send.dataset.analyticsId = 'qbc-inv-send';
  send.disabled = !(v.allInvoiceIds || []).length;
  send.addEventListener('click', () => sendInvoices(ids(), warnings, send));
  row.append(send, fixLink('Undo this run in AveeCare', '/billing'));
  nodes.push(row);
  area.replaceChildren(...nodes);
}

async function sendInvoices(ids, warnings, btn) {
  if (inv.busy) return;
  const area = $('inv-review');
  if (!ids.length) { area.prepend(callout('bad', 'None of these invoices is ready. Tick "Also send" to send them anyway.')); return; }
  inv.busy = true;
  btn.disabled = true;
  try {
    let res = await aveecare('billing', 'qbd-queue-invoices', { invoiceIds: ids, rounds: true, ...(warnings.length ? { acknowledgedWarnings: warnings } : {}) });
    for (let i = 0; (res?.remainingInvoiceIds || []).length && i < 200; i += 1) {
      const left = res.remainingInvoiceIds;
      const more = await aveecare('billing', 'qbd-queue-invoices', { invoiceIds: left, rounds: true });
      if ((more?.remainingInvoiceIds || []).length >= left.length) throw new Error('Sending stopped making progress. Send again for the rest.');
      res = { ...more, queued: (res.queued || 0) + (more?.queued || 0) };
    }
    const n = res?.queued || 0;
    inv.created = null;
    if (n === 0) {
      area.replaceChildren(callout('warn', (res?.skipped || []).map((s) => s.reason).filter(Boolean).length ? res.skipped.map((s) => s.reason) : 'Nothing was queued.'));
      return;
    }
    await syncAfterQueue(area, `${plural(n, 'invoice', 'invoices')} queued for QuickBooks.`);
  } catch (e) {
    area.replaceChildren(callout('bad', errText(e)));
  } finally {
    inv.busy = false;
    btn.disabled = false;
  }
}

// ---------- recent sends: what is in QuickBooks, and fixing it ----------
//
// The same send history and undo the web app's "QuickBooks Desktop send
// history" panel uses (components/qbwc/qbd-send-history.tsx): billing's
// qbd-send-history, or payroll's for someone with Billing turned off, and
// qbd-queue-changes / queueQuickBooksDesktopChanges to remove records.
// Nothing changes QuickBooks here: each press queues work for the next sync.

const hist = { data: null, viaPayroll: false, busy: false, invoiceAction: 'delete' };

const recordStateWords = {
  'in-quickbooks': 'In QuickBooks',
  waiting: 'Waiting to send',
  refused: 'Refused by QuickBooks',
  'not-in-quickbooks': 'Not in QuickBooks',
};

const changeStateWords = {
  pending: 'Waiting for the next QuickBooks sync',
  running: 'Being done in QuickBooks now',
  retry: 'Will try again on the next sync',
  done: 'Done in QuickBooks',
  'already-gone': 'Already gone from QuickBooks',
  held: 'Needs your decision',
  conflict: 'Changed in QuickBooks since AveeCare sent it',
  failed: 'QuickBooks refused it',
  'kept-theirs': 'Kept the QuickBooks version',
  canceled: 'Canceled',
};

const isPayrollRecord = (t) => t === 'visit' || t === 'block';
/** Payroll records go through payroll-api, so someone with Billing off can still fix a payroll send. */
const writeApi = (payrollRecord) => (hist.viaPayroll || payrollRecord ? 'payroll' : 'billing');

async function loadHistory() {
  const area = $('hist-area');
  if (!area.childElementCount) area.replaceChildren(el('p', 'muted small', 'Reading AveeCare…'));
  try {
    try {
      hist.data = await aveecare('billing', 'qbd-send-history', { scope: 'all', days: 14 });
      hist.viaPayroll = false;
    } catch (e) {
      // Only Billing turned off for this person falls back to payroll's own
      // history. Any other failure (a timeout, say) is shown, so invoice
      // batches never quietly vanish and writes are never routed to payroll.
      if (e?.code !== 'CAPABILITY_OFF') throw e;
      hist.data = await aveecare('payroll', 'getQuickBooksDesktopSendHistory', { days: 14 });
      hist.viaPayroll = true;
    }
    renderHistoryArea();
  } catch (e) {
    area.replaceChildren(callout('bad', errText(e)));
  }
}

function groupDecisions(changes) {
  const groups = new Map();
  for (const c of changes) {
    const key = c.state === 'conflict' ? `one:${c.id}` : `${c.state}:${c.reason || ''}:${c.kind}:${c.action}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  return [...groups.values()];
}

function decisionChoices(first) {
  if (first.state === 'conflict') return [['apply-ours', "Use AveeCare's version"], ['keep-theirs', 'Keep the QuickBooks version']];
  if (first.state === 'held' && ['paycheck', 'paycheck-unknown', 'billed'].includes(first.reason)) return [['go-ahead', 'Go ahead anyway'], ['cancel', 'Cancel']];
  return [['retry', 'Try again'], ['cancel', 'Cancel']];
}

async function resolveGroup(changes, decision, btn) {
  if (hist.busy) return;
  hist.busy = true;
  btn.disabled = true;
  let failed = 0;
  let firstError = '';
  for (const c of changes) {
    const api = writeApi(isPayrollRecord(c.recordType));
    try {
      await aveecare(api, api === 'payroll' ? 'resolveQuickBooksDesktopChange' : 'qbd-resolve-change', { changeId: c.id, decision });
    } catch (e) {
      failed += 1;
      if (!firstError) firstError = errText(e);
    }
  }
  hist.busy = false;
  await loadHistory();
  if (failed) $('hist-area').prepend(callout('bad', `${plural(failed, 'decision', 'decisions')} did not go through: ${firstError}`));
}

function decisionCard(changes) {
  const first = changes[0];
  const box = el('div', 'callout warn decision');
  const verb = first.kind === 'update' ? 'Update' : first.action === 'void' ? 'Void' : first.action === 'resend' ? 'Delete and send again' : 'Remove';
  box.append(el('p', 'review-sub', `${verb}: ${changeStateWords[first.state] || first.state}`));
  const names = changes.slice(0, 4).map((c) => c.label).join(', ') + (changes.length > 4 ? `, and ${changes.length - 4} more` : '');
  box.append(el('p', 'small', names));
  if (first.message) box.append(el('p', 'small', first.message));
  if (first.fix) box.append(el('p', 'small muted', first.fix));
  const actions = el('div', 'callout-actions');
  for (const [decision, label] of decisionChoices(first)) {
    const quiet = decision === 'cancel' || decision === 'keep-theirs';
    const b = el('button', quiet ? 'btn small-btn' : 'btn primary small-btn', changes.length > 1 && !quiet ? `${label} (${changes.length})` : label);
    b.type = 'button';
    b.dataset.analyticsId = `qbc-hist-${decision}`;
    b.addEventListener('click', () => resolveGroup(changes, decision, b));
    actions.append(b);
  }
  box.append(actions);
  return box;
}

const batchTitle = { payroll: 'Payroll', invoices: 'Invoices', payments: 'Payments' };

function batchSummary(b) {
  const count = {};
  for (const r of b.records) count[r.state] = (count[r.state] || 0) + 1;
  const parts = [];
  if (count['in-quickbooks']) parts.push(`${count['in-quickbooks']} in QuickBooks`);
  if (count.refused) parts.push(`${count.refused} refused`);
  if (count.waiting) parts.push(`${count.waiting} waiting`);
  if (count['not-in-quickbooks']) parts.push(`${count['not-in-quickbooks']} not in QuickBooks`);
  return parts.join(' · ');
}

async function removeRecords(batch, records, invoiceAction, btn, confirmArea) {
  if (hist.busy || !records.length) return;
  hist.busy = true;
  btn.disabled = true;
  // Answer the press at once: the queueing below runs in rounds on AveeCare's
  // server and a big batch takes a while (Cal, 2026-12-07: ~30 s of nothing).
  const total = records.length;
  const verbing = batch.kind === 'invoices' && invoiceAction === 'void' ? 'Voiding' : 'Removing';
  const progress = el('div', 'callout ok');
  const progressText = el('p', null, '');
  const bar = el('progress');
  bar.max = total;
  bar.value = 0;
  progress.append(progressText, bar);
  const say = (n) => { progressText.textContent = `${verbing} ${plural(total, 'record', 'records')}: ${n.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} queued for the next sync…`; bar.value = n; };
  say(0);
  confirmArea?.replaceChildren(progress);
  for (const r of records) r.openChangeId = r.openChangeId || 'pending';
  const api = writeApi(batch.kind === 'payroll');
  const op = api === 'payroll' ? 'queueQuickBooksDesktopChanges' : 'qbd-queue-changes';
  const request = {
    kind: 'undo',
    action: batch.kind === 'invoices' ? invoiceAction : 'delete',
    records: records.map((r) => ({ recordType: r.recordType, recordId: r.recordId })),
  };
  let queued = 0;
  const refused = [];
  try {
    // The server queues what it has time for and names the rest; send the
    // rest again under the same job until none remain (as the web app does).
    const first = await aveecare(api, op, request);
    queued += (first?.queued || []).length;
    refused.push(...(first?.refused || []));
    say(queued);
    let rest = first?.remaining || [];
    while (rest.length) {
      const next = await aveecare(api, op, { ...request, records: rest, jobId: first.jobId });
      queued += (next?.queued || []).length;
      refused.push(...(next?.refused || []));
      say(queued);
      const left = next?.remaining || [];
      if (left.length >= rest.length) {
        refused.push(...left.map(() => ({ message: 'This record could not be queued. Try again.' })));
        break;
      }
      rest = left;
    }
  } catch (e) {
    refused.push({ message: errText(e) });
  }
  hist.busy = false;
  await loadHistory();
  const area = $('hist-area');
  if (refused.length) area.prepend(callout('bad', `${plural(refused.length, 'record was', 'records were')} not queued: ${refused[0].message}`));
  if (queued) await syncAfterQueue(area, `${plural(queued, 'record', 'records')} will be removed from QuickBooks.`);
}

function batchNode(b) {
  const d = el('details', 'batch');
  const sum = el('summary');
  sum.append(
    el('span', 'batch-title', `${batchTitle[b.kind] || b.kind} · ${when(b.queuedAt)}`),
    el('span', 'muted small', ` ${plural(b.records.length, 'record', 'records')} · ${batchSummary(b)}`),
  );
  d.append(sum);
  const list = el('ul', 'record-list');
  const remove = el('button', 'btn small-btn', 'Remove selected from QuickBooks');
  const boxes = [];
  for (const r of b.records) {
    const li = el('li', `record ${r.state}`);
    const removable = r.state === 'in-quickbooks' && !r.openChangeId;
    const box = el('input');
    box.type = 'checkbox';
    box.disabled = !removable;
    box.setAttribute('aria-label', r.label);
    box.addEventListener('change', () => { remove.disabled = !chosen().length; });
    boxes.push([box, r]);
    const main = el('div', 'record-main');
    const day = r.date ? shortDate(String(r.date).slice(0, 10)) : '';
    main.append(el('div', null, day && !r.label.includes(day) ? `${r.label} · ${day}` : r.label));
    const state = r.openChangeId ? 'A change is waiting for the next sync' : (recordStateWords[r.state] || r.state);
    main.append(el('div', 'muted small', r.detail ? `${state}: ${r.detail}` : state));
    li.append(box, main);
    list.append(li);
  }
  d.append(list);
  // What is ticked right now, read from the boxes at the moment of the press.
  const chosen = () => boxes.filter(([box]) => box.checked && !box.disabled).map(([, r]) => r);
  const confirmArea = el('div', 'review');
  const actions = el('div', 'send-actions');
  remove.type = 'button';
  remove.disabled = true;
  remove.dataset.analyticsId = 'qbc-hist-remove';
  // This batch's own delete-or-void choice; the confirmation captures it.
  let invoiceAction = hist.invoiceAction;
  remove.addEventListener('click', () => confirmRemoval(b, chosen(), invoiceAction, confirmArea, actions));
  const inQb = boxes.filter(([box]) => !box.disabled);
  const all = el('button', 'link', `Select all ${inQb.length} in QuickBooks`);
  all.type = 'button';
  all.hidden = inQb.length < 2;
  all.dataset.analyticsId = 'qbc-hist-select-all';
  all.addEventListener('click', () => {
    for (const [box] of inQb) box.checked = true;
    remove.disabled = !chosen().length;
  });
  actions.append(remove, all);
  if (b.kind === 'invoices' && inQb.length) {
    const pick = el('select');
    pick.setAttribute('aria-label', 'How to remove invoices');
    for (const [v, label] of [['delete', 'Delete the invoices'], ['void', 'Void the invoices (kept at zero)']]) {
      const o = el('option', null, label);
      o.value = v;
      pick.append(o);
    }
    pick.value = invoiceAction;
    pick.addEventListener('change', () => {
      invoiceAction = pick.value;
      hist.invoiceAction = pick.value; // the starting choice when the list is drawn again
    });
    actions.append(pick);
  }
  if (b.records.some((r) => r.state === 'refused')) {
    actions.append(fixLink('Fix in AveeCare', b.kind === 'payroll' ? '/payroll' : '/billing'));
    const again = el('button', 'btn small-btn', 'Sync again');
    again.type = 'button';
    again.title = 'Refused records stay queued and are tried again on every sync.';
    again.dataset.analyticsId = 'qbc-hist-sync-again';
    again.addEventListener('click', () => { showTab('sync'); startSync(); });
    actions.append(again);
  }
  d.append(actions, confirmArea);
  return d;
}

/** Name exactly what will be removed, and how, before anything is queued. */
function confirmRemoval(batch, records, invoiceAction, area, actions) {
  if (!records.length) return;
  const how = batch.kind === 'invoices'
    ? (invoiceAction === 'void' ? 'voided (kept in QuickBooks at zero)' : 'deleted from QuickBooks')
    : 'removed from QuickBooks';
  const box = el('div', 'callout warn decision');
  box.dataset.testid = 'qbc-remove-confirm';
  box.append(el('p', 'review-sub', `${plural(records.length, 'record', 'records')} will be ${how} on the next sync:`));
  const ul = el('ul', 'plain-list');
  for (const r of records.slice(0, 12)) ul.append(el('li', 'small', r.label));
  if (records.length > 12) ul.append(el('li', 'small', `and ${records.length - 12} more`));
  box.append(ul);
  box.append(el('p', 'small muted', 'Records changed in QuickBooks since, or already on a paycheck or paid, are not touched; each one tells you why.'));
  const row = el('div', 'callout-actions');
  const go = el('button', 'btn primary small-btn', batch.kind === 'invoices' && invoiceAction === 'void' ? 'Void them' : 'Remove them');
  go.type = 'button';
  go.dataset.analyticsId = 'qbc-hist-remove-confirm';
  const keep = el('button', 'btn small-btn', 'Keep them');
  keep.type = 'button';
  keep.addEventListener('click', () => { area.replaceChildren(); actions.hidden = false; });
  // Exactly the records and the action this confirmation names.
  go.addEventListener('click', () => { keep.disabled = true; removeRecords(batch, records, invoiceAction, go, area); });
  row.append(go, keep);
  box.append(row);
  actions.hidden = true;
  area.replaceChildren(box);
}

function renderHistoryArea() {
  const area = $('hist-area');
  const data = hist.data || { batches: [], changes: [] };
  const nodes = [];
  const needs = (data.changes || []).filter((c) => c.state === 'held' || c.state === 'conflict' || c.state === 'failed');
  for (const g of groupDecisions(needs)) nodes.push(decisionCard(g));
  const waiting = (data.changes || []).filter((c) => c.state === 'pending' || c.state === 'running' || c.state === 'retry');
  if (waiting.length) {
    const c = callout('ok', `${plural(waiting.length, 'change is', 'changes are')} waiting for the next QuickBooks sync.`);
    const actions = el('div', 'callout-actions');
    const go = el('button', 'btn small-btn', 'Sync now');
    go.type = 'button';
    go.dataset.analyticsId = 'qbc-hist-sync-now';
    go.addEventListener('click', () => { showTab('sync'); startSync(); });
    actions.append(go);
    c.append(actions);
    nodes.push(c);
  }
  for (const b of data.batches || []) if ((b.records || []).length) nodes.push(batchNode(b));
  if (!nodes.length) nodes.push(el('p', 'muted small', 'Nothing was sent to QuickBooks in the last 14 days.'));
  area.replaceChildren(...nodes);
}

// ---------- matching dates ----------

/**
 * "Match payroll" under Invoices (and "Match invoices" under Payroll): one
 * click copies the other card's range. Shown only when the two differ.
 */
function renderMatchLinks() {
  for (const [mine, other, slot, word] of [['pay', 'inv', 'pay-match', 'invoices'], ['inv', 'pay', 'inv-match', 'payroll']]) {
    const box = $(slot);
    if (!box) continue;
    const s = $(`${other}-start`).value;
    const e = $(`${other}-end`).value;
    const same = s === $(`${mine}-start`).value && e === $(`${mine}-end`).value;
    if (!s || !e || s > e || same) { box.replaceChildren(); continue; }
    const b = el('button', 'match-link');
    b.type = 'button';
    b.dataset.analyticsId = `qbc-${mine}-match-${word}`;
    b.title = `Use the same dates as ${word === 'payroll' ? 'Payroll' : 'Invoices'} above or below.`;
    b.append(el('span', 'match-word', `Match ${word}`), el('span', 'match-dates', `${shortDate(s)} – ${shortDate(e)}`));
    b.addEventListener('click', () => {
      $(`${mine}-start`).value = s;
      $(`${mine}-end`).value = e;
      for (const id of [`${mine}-start`, `${mine}-end`]) $(id).dispatchEvent(new Event('change'));
    });
    box.replaceChildren(b);
  }
}

// ---------- wiring ----------

function initSendTab() {
  const p = rememberedRange('qbc.payRange');
  $('pay-start').value = p.start;
  $('pay-end').value = p.end;
  const i = rememberedRange('qbc.invRange');
  $('inv-start').value = i.start;
  $('inv-end').value = i.end;
  $('pay-check').addEventListener('click', reviewPayroll);
  $('inv-check').addEventListener('click', reviewInvoices);
  $('hist-refresh').addEventListener('click', loadHistory);
  // Read on demand: when the Send tab is opened, and after each sync.
  document.querySelector('[data-tab=send]').addEventListener('click', loadHistory);
  listen('sync-finished', () => {
    // Stale notes first, so the history below redraws into a clean area.
    for (const n of clearOnSyncFinished) if (n.node.isConnected) n.area.replaceChildren();
    clearOnSyncFinished.clear();
    if (!$('tab-send').hidden || hist.data) loadHistory();
  });
  // A changed range makes the review on screen stale.
  for (const id of ['pay-start', 'pay-end']) $(id).addEventListener('change', () => { pay.check = null; $('pay-review').replaceChildren(); });
  for (const id of ['inv-start', 'inv-end']) $(id).addEventListener('change', () => { if (!inv.created) $('inv-review').replaceChildren(); });
  for (const id of ['pay-start', 'pay-end', 'inv-start', 'inv-end']) $(id).addEventListener('change', renderMatchLinks);
  renderMatchLinks();
}

document.addEventListener('DOMContentLoaded', initSendTab);

/** True while a Send-tab run or a removal is partway (app.js holds updates until it ends). */
function sendTabBusy() {
  return pay.busy || inv.busy || hist.busy;
}
