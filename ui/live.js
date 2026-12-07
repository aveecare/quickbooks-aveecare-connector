// AveeCare QuickBooks Connector: what is happening right now, for the whole agency.
//
// The same live status the AveeCare activity bar shows on every staff page
// (payroll-api getQuickBooksDesktopLiveStatus): a payroll or invoice run the
// server is finishing on its own, with its progress and Cancel; what is waiting
// for QuickBooks; whether sending is paused, with Pause/Resume; a sync that has
// gone quiet. It polls every few seconds while the window is open, and at once
// after anything that changes it, so nobody has to guess whether work is moving.

const LIVE_POLL_MS = 4000;
/** A server run not heard from in this long has stalled (shared/background-runs.ts uses 90 s). */
const RUN_STALL_MS = 90_000;
/** A sync session whose last message is this old has gone quiet. */
const SESSION_QUIET_MS = 120_000;
/** A press waiting on a server run stops waiting once it has been silent this long. */
const WAIT_GIVE_UP_MS = 180_000;

const live = { data: null, error: null, timer: null, busy: false, signedIn: false };

const liveCall = (operation, input) => invoke('aveecare_call', { api: 'payroll', operation, input: input || {} });
const liveBillingCall = (operation, input) => invoke('aveecare_call', { api: 'billing', operation, input: input || {} });

function ago(iso, nowIso) {
  const t = Date.parse(iso || '');
  const now = Date.parse(nowIso || '') || Date.now();
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  return `${Math.round(m / 60)} h ago`;
}

/** The server run's line: what it is doing, how far, stalled or finished. */
function runNode(run, nowIso) {
  if (!run || !run.jobId || !run.state) return null;
  const now = Date.parse(nowIso || '') || Date.now();
  const beat = Date.parse(run.heartbeatAt || run.startedAt || '');
  const finished = Date.parse(run.finishedAt || '');
  // A run that finished cleanly says so for a minute, then gives way: its
  // "queued, goes over at the next sync" is stale once the sync has run
  // (Cal, 2026-12-07). One with problems, canceled or failed stays ten minutes.
  const clean = run.state === 'done' && !(Array.isArray(run.problems) && run.problems.length);
  if (run.state !== 'running' && Number.isFinite(finished) && now - finished > (clean ? 60_000 : 10 * 60_000)) return null;
  const stalled = run.state === 'running' && Number.isFinite(beat) && now - beat > RUN_STALL_MS;
  const box = el('div', `live-run ${stalled ? 'bad' : run.state === 'failed' ? 'bad' : run.state === 'running' ? 'busy' : run.state === 'canceled' ? 'idle' : 'ok'}`);
  const head = el('div', 'live-run-head');
  const title = el('div', 'live-run-title', run.label || 'A run');
  const unit = run.unit || 'items';
  const count = run.total ? `${run.done.toLocaleString('en-US')} of ${run.total.toLocaleString('en-US')} ${unit}` : `${(run.done || 0).toLocaleString('en-US')} ${unit}`;
  const word = stalled
    ? `Stalled: not heard from ${ago(run.heartbeatAt, nowIso)}. AveeCare restarts it on its own; if it stays stalled, cancel and run it again (nothing is done twice).`
    : run.state === 'running' ? `Running on AveeCare's server · ${count} · updated ${ago(run.heartbeatAt, nowIso)}. You can close this window; it keeps going.`
      : run.state === 'done' ? `Finished · ${count}`
        : run.state === 'canceled' ? `Canceled · ${count} done before it stopped`
          : `Stopped with a problem · ${count} done`;
  head.append(title);
  if (run.state === 'running') {
    const cancel = el('button', 'btn quiet small-btn', 'Cancel');
    cancel.dataset.analyticsId = 'qbc-live-run-cancel';
    cancel.addEventListener('click', () => cancelRun(run, cancel));
    head.append(cancel);
  }
  box.append(head, el('div', 'muted small', word));
  if (run.total) {
    const bar = el('div', 'bar');
    const fill = el('div', 'bar-fill');
    fill.style.width = `${Math.max(2, Math.min(100, Math.round((100 * (run.done || 0)) / run.total)))}%`;
    bar.append(fill);
    box.append(bar);
  }
  if (run.message) box.append(el('div', 'small', run.message));
  if (Array.isArray(run.problems) && run.problems.length) {
    const ul = el('ul', 'live-problems');
    for (const p of run.problems.slice(0, 8)) ul.append(el('li', 'small', `${p.name}: ${p.reason}`));
    if (run.problems.length > 8) ul.append(el('li', 'muted small', `and ${run.problems.length - 8} more`));
    box.append(ul);
  }
  return box;
}

async function cancelRun(run, btn) {
  btn.disabled = true;
  try {
    // Either API answers for the agency's one run slot; payroll runs go to payroll.
    await (run.kind === 'invoice-run' ? liveBillingCall : liveCall)('cancelBackgroundRun', { jobId: run.jobId });
  } catch (e) {
    live.error = e?.message || String(e);
  }
  pollLiveSoon(0);
}

async function setPaused(paused, btn) {
  btn.disabled = true;
  try {
    await liveCall('setQuickBooksDesktopPaused', { paused });
  } catch (e) {
    live.error = e?.message || String(e);
  }
  pollLiveSoon(0);
}

function renderLive() {
  const area = $('live-status');
  if (!area) return;
  const d = live.data;
  if (!live.signedIn || (!d && !live.error)) { area.hidden = true; return; }
  area.hidden = false;
  const nodes = [];
  if (live.error) nodes.push(el('div', 'callout bad small', `Could not read what AveeCare is doing: ${live.error}`));
  if (d) {
    const run = runNode(d.backgroundRun, d.now);
    if (run) nodes.push(run);
    // While this window's own sync runs, its progress card says all of it;
    // the agency-wide line would only repeat it with other numbers.
    const ownSync = typeof state !== 'undefined' && state.running;
    if (d.connected && !(ownSync && !d.pausedAt)) {
      const row = el('div', 'live-line');
      const parts = [];
      if (d.visitsWaiting) parts.push(`${d.visitsWaiting.toLocaleString('en-US')}${d.visitsWaitingMore ? '+' : ''} visits waiting to send`);
      const c = d.changesWaiting || {};
      if (c.removals) parts.push(`${c.removals.toLocaleString('en-US')} removals waiting`);
      if (c.updates) parts.push(`${c.updates.toLocaleString('en-US')} updates waiting`);
      if (c.needsDecision) parts.push(`${c.needsDecision.toLocaleString('en-US')} need your decision (Send tab)`);
      const s = d.session;
      if (s && s.startedAt) {
        const quiet = Date.parse(d.now) - Date.parse(s.lastActivityAt || s.startedAt) > SESSION_QUIET_MS;
        const who = s.via === 'connector' ? 'a Connector' : 'the Web Connector';
        parts.unshift(quiet
          ? `A sync from ${who} has gone quiet (last heard ${ago(s.lastActivityAt, d.now)}); it ends on its own and nothing it did is lost`
          : `A sync from ${who} is running${s.planSteps ? `: step ${s.step} of ${s.planSteps}` : ''}`);
      }
      // Shown only while there is something to say: an idle "Nothing waiting"
      // line sat above every screen for good and said nothing the sync card
      // below does not (Cal, 2026-12-07). Pause is offered while work waits
      // or a sync runs; Resume sits on the paused notice.
      if (parts.length && !d.pausedAt) {
        row.append(el('div', 'small', parts.join(' · ')));
        const pause = el('button', 'btn quiet small-btn', 'Pause sending');
        pause.dataset.analyticsId = 'qbc-live-pause';
        pause.addEventListener('click', () => setPaused(true, pause));
        row.append(pause);
        nodes.push(row);
      }
      if (d.pausedAt) {
        const paused = el('div', 'live-line callout warn small');
        paused.append(el('div', 'small', `Sending to QuickBooks is paused (since ${ago(d.pausedAt, d.now)})${parts.length ? `: ${parts.join(' · ')}` : ''}. A running sync stops at its next message; nothing waiting is lost.`));
        const resume = el('button', 'btn quiet small-btn', 'Resume sending');
        resume.dataset.analyticsId = 'qbc-live-resume';
        resume.addEventListener('click', () => setPaused(false, resume));
        paused.append(resume);
        nodes.push(paused);
      }
    }
  }
  area.replaceChildren(...nodes);
  // Nothing running, waiting or paused: no empty card.
  area.hidden = nodes.length === 0;
}

async function pollLive() {
  clearTimeout(live.timer);
  if (live.busy) return;
  live.busy = true;
  try {
    live.data = await liveCall('getQuickBooksDesktopLiveStatus', {});
    live.error = null;
  } catch (e) {
    const m = e?.message || String(e);
    // Signed out or no QuickBooks Desktop connection: nothing to show.
    if (/sign in|not connected/i.test(m)) live.data = null;
    else live.error = m;
  } finally {
    live.busy = false;
  }
  renderLive();
  // Faster while a server run is going, so its count moves as it does.
  const running = live.data?.backgroundRun?.state === 'running' || !!live.data?.session;
  live.timer = setTimeout(pollLive, running ? 2000 : LIVE_POLL_MS);
}

function pollLiveSoon(ms) {
  clearTimeout(live.timer);
  live.timer = setTimeout(pollLive, ms);
}

/** Called once signed in (and on sign-out with false). */
function setLiveSignedIn(on) {
  live.signedIn = on;
  if (on) pollLiveSoon(0);
  else { clearTimeout(live.timer); live.data = null; renderLive(); }
}

/** Wait for a server run to finish, calling onTick with each read. Resolves with the final run. */
async function waitForServerRun(api, jobId, onTick) {
  for (;;) {
    let run;
    try {
      run = await invoke('aveecare_call', { api, operation: 'getBackgroundRun', input: {} });
    } catch (e) {
      // One failed read is not the run failing: try again.
      onTick?.(null, e);
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    if (run?.jobId && run.jobId !== jobId) return { ...run, superseded: true };
    onTick?.(run, null);
    if (run?.state && run.state !== 'running') { pollLiveSoon(0); return run; }
    // A run whose heartbeat stopped will never leave 'running' on its own: hand
    // the buttons back and say so, instead of polling forever.
    const beat = Date.parse(run?.heartbeatAt || run?.startedAt || '');
    if (run?.state === 'running' && Number.isFinite(beat) && Date.now() - beat > WAIT_GIVE_UP_MS) {
      pollLiveSoon(0);
      return { ...run, stalled: true, message: 'This run stopped answering on AveeCare’s server. What finished is kept. Cancel it from the status panel and run it again; nothing is done twice.' };
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
}
