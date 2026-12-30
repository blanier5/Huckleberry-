import { createStore } from './store.js';
import { predict } from './predict.js';
import { groupByDay, classifySleep } from './analysis.js';
import { parseHuckleberryCSV } from './huckleberry.js';
import { createSync, parseInvite } from './sync.js';
import { PRIORITIES } from './planner.js';
import { PACES, RANGES, DEFAULT_PACE, recentBedtime, recentWake } from './shift.js';
import { REASONS, SETTLE_LABELS, activeRecovery, reasonLabels } from './recovery.js';
import { createAlerts } from './alerts.js';
import { DEFAULT_WINDOW_PLAN, DEFAULT_LATEST_BED, evaluateWindowPlan } from './windowplan.js';
import { AGE_TABLE, SOURCES, growthStep, applyGrowth, ageProfile, LAST_MONTH } from './ageplan.js';
import { cleanSettingsPatch } from './settings.js';
import { describeTiming as timing } from './timing.js';
import {
  MIN,
  startOfDay,
  ageInMonths,
  fmtAge,
  fmtClock,
  fmtDuration,
  fmtMinutesAsClock,
  fmtRelative,
  dayLabel,
  toInputValue,
  fromInputValue,
  parseDateOnly,
  parseHHMM,
  toHHMM,
} from './time.js';

const store = createStore();
const sync = createSync({ store });
const alerts = createAlerts({ store, sync, predict: (now) => prediction(now) });
const ui = { tab: 'today', historyDays: 14, whyOpen: false, quiet: false, dirty: false, preview: null, joining: null, joinText: '', prevBedtime: null };

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const num = (n) => n.toLocaleString();

const svg = (d) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICONS = {
  today: svg('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>'),
  history: svg('<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>'),
  settings: svg('<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>'),
};
const TABS = [
  ['today', 'Today'],
  ['history', 'History'],
  ['settings', 'Settings'],
];

function prediction(now = Date.now()) {
  const { baby, settings, sleeps } = store.state;
  return predict({ sleeps, baby, settings, now });
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function render() {
  renderHeader();
  renderMain();
  renderTabs();
}

function renderHeader() {
  const { baby } = store.state;
  $('top').hidden = !baby;
  if (!baby) return;
  $('top').innerHTML = `<h1>${esc(baby.name || 'Baby')}</h1><span class="head-right">${syncDot()}<span class="chip">${fmtAge(ageInMonths(baby.birth, Date.now()))}</span></span>`;
}

function syncLabel() {
  if (!sync.enabled) return 'Sync is off';
  const { state, message, lastOk } = sync.status;
  if (state === 'syncing') return 'Syncing…';
  if (state === 'offline') return "Offline. Changes are saved on this phone and will sync when you're back online.";
  if (state === 'error') return message || 'Sync problem.';
  if (!lastOk) return 'Sync is on';
  return Date.now() - lastOk < MIN ? 'Synced just now' : `Synced ${fmtRelative(lastOk, Date.now())}`;
}

function syncDot() {
  if (!sync.enabled) return '';
  const label = syncLabel();
  return `<span class="sync-dot ${sync.status.state}" role="img" aria-label="${esc(label)}" title="${esc(label)}"></span>`;
}

function renderTabs() {
  const tabs = $('tabs');
  tabs.hidden = !store.state.baby;
  tabs.innerHTML = TABS.map(
    ([id, label]) =>
      `<button type="button" data-action="tab" data-tab="${id}" ${ui.tab === id ? 'aria-current="page"' : ''}>${ICONS[id]}${label}${
        id === 'settings' && sync.dbOutdated ? '<span class="badge" role="img" aria-label="Needs attention: database update"></span>' : ''
      }</button>`,
  ).join('');
}

function renderMain() {
  const main = $('main');
  if (!store.state.baby) {
    main.innerHTML = viewOnboarding();
    return;
  }
  const view = { today: viewToday, history: viewHistory, settings: viewSettings }[ui.tab];
  main.innerHTML = `<div class="stack">${view()}</div>`;
}

function viewOnboarding() {
  const joining = ui.joining?.state === 'working';
  return `
    <div class="welcome stack">
      <div>
        <h1>Napberry</h1>
        <p>Record naps in one tap and get nap and bedtime suggestions that learn your baby's rhythm.</p>
      </div>
      ${joining ? '<section class="card empty" role="status"><h2>Joining…</h2><p class="muted">Fetching your baby and sleep history.</p></section>' : ''}
      <form id="onboard" class="card" ${joining ? 'hidden' : ''}>
        <label class="field"><span>Baby's name</span><input type="text" name="name" autocomplete="off" required></label>
        <label class="field"><span>Birth date</span><input type="date" name="birth" max="${toInputValue(Date.now()).slice(0, 10)}" required></label>
        <p class="muted small" style="margin-top:10px">Age sets the starting wake windows. After this you can import your Huckleberry history.</p>
        <button class="btn" style="margin-top:16px">Get started</button>
      </form>
      <form id="join" class="card" ${joining ? 'hidden' : ''}>
        <h2>Already using Napberry on another phone?</h2>
        <p class="muted small">Paste the invite link or code from that phone (Settings, then Sync) to share the same baby and sleep log. Nothing to type again.</p>
        <label class="field"><span>Invite link or code</span><textarea name="invite" rows="2" autocomplete="off" autocapitalize="off" spellcheck="false" required>${esc(ui.joinText)}</textarea></label>
        <p class="error" ${ui.joining?.error ? '' : 'hidden'}>${esc(ui.joining?.error ?? '')}</p>
        <button class="btn secondary" style="margin-top:14px">Join</button>
      </form>
      <p class="muted small">Your data is stored on this device. Sync with another phone is optional and set up in Settings. Napberry gives general guidance, not medical advice.</p>
    </div>`;
}

/** The notes a parent has put on a sleep, as " · fell asleep early · several failed transfers". */
function sleepTags(s) {
  const tags = [];
  if (s.flags?.early) tags.push('fell asleep early');
  if (SETTLE_LABELS[s.flags?.settle]) tags.push(SETTLE_LABELS[s.flags.settle]);
  if (s.flags?.cut) tags.push('cut short');
  if (s.flags?.mood) tags.push(`woke ${s.flags.mood}`);
  return tags.map((t) => ` · ${t}`).join('');
}

function sleepRow(s, now, groupDate) {
  const minutes = ((s.end ?? now) - s.start) / MIN;
  // A night that began the evening before is listed under the morning it ends, so say which evening.
  const prefix = startOfDay(s.start) !== groupDate ? `${new Date(s.start).toLocaleDateString([], { weekday: 'short' })} ` : '';
  const range = `${prefix}${fmtClock(s.start)} – ${s.end == null ? 'now' : fmtClock(s.end)}`;
  return `<li><button type="button" class="row" data-action="edit" data-id="${esc(s.id)}">
    <span class="dot ${s.kind === 'night' ? 'night' : ''}"></span>
    <span class="grow"><span class="title">${s.kind === 'night' ? 'Night sleep' : 'Nap'}</span><br>
    <span class="meta">${range}${sleepTags(s)}${s.notes ? ` · ${esc(s.notes)}` : ''}</span></span>
    <span class="end">${fmtDuration(minutes)}</span></button></li>`;
}

function planRows(items) {
  return items
    .map((i) => {
      if (i.kind === 'bedtime') {
        const off = Math.round(i.offset);
        const note =
          Math.abs(off) >= 10 ? `Target ${fmtClock(i.desired)}; expected about ${fmtDuration(Math.abs(off))} ${off > 0 ? 'later' : 'earlier'}` : `On target for ${fmtClock(i.desired)}`;
        const routine = i.routineAt != null ? `Routine ${fmtClock(i.routineAt)} · ` : '';
        return `<li><div class="row"><span class="dot bed"></span><span class="grow"><span class="title">Bedtime</span><br><span class="meta">${routine}${note}</span></span><span class="end">${fmtClock(i.at)}</span></div></li>`;
      }
      const routine = i.routineAt != null ? `Routine ${fmtClock(i.routineAt)} · ` : '';
      const note = routine + (i.bridge ? `Short bridge nap, about ${fmtDuration(i.len)}, so bedtime isn't far off` : `about ${fmtDuration(i.len)}`);
      return `<li><div class="row"><span class="dot"></span><span class="grow"><span class="title">Nap ${i.number}${i.bridge ? ' · bridge' : ''}</span><br><span class="meta">${note}</span></span><span class="end">${fmtClock(i.at)}</span></div></li>`;
    })
    .join('');
}

function basisChip(p) {
  return p.learned
    ? `Learned from your last ${p.learned.days} days. Suggestions get sharper as you log more.`
    : `Based on typical sleep at ${fmtAge(p.ageMonths)}. Import your Huckleberry history or log a few days and it will learn your baby's own rhythm.`;
}

function todayLog(now) {
  const from = startOfDay(now);
  return store.state.sleeps.filter((s) => (s.end ?? now) >= from).sort((a, b) => b.start - a.start);
}

const capital = (str) => str.charAt(0).toUpperCase() + str.slice(1);

/** Shown while the day counts as a rough one: what that changes, and how to switch it off or edit it. */
function viewRecoveryCard(p) {
  const st = p.strain;
  if (!st?.relaxed) return '';
  const why = st.manual
    ? st.manualReasons.length
      ? `Rough-day mode: ${reasonLabels(st.manualReasons).join(', ')}.`
      : 'Rough-day mode is on.'
    : `${capital(st.signals.join(', '))} today.`;
  return `
    <section class="card recovery" id="recovery" aria-label="Rough day">
      <h2>Taking it easy today</h2>
      <p class="small">${esc(why)}</p>
      <p class="muted small">Napberry won't ask you to wake her to protect bedtime. Naps can run long, an extra nap is fine, and bedtime can move earlier or later if she needs the sleep.</p>
      <div class="links">
        <button type="button" class="link" data-action="rough-day">${st.manual ? 'Change' : 'Add what happened…'}</button>
        ${st.manual ? '<button type="button" class="link" data-action="rough-day-off">Back to normal</button>' : ''}
      </div>
    </section>`;
}

const lastDone = () => store.state.sleeps.filter((s) => s.end != null).sort((a, b) => b.start - a.start)[0] ?? null;

/** The trial of the family's own wake windows: which day it is, and (after it) what the numbers suggest. */
function viewExperimentCard(now) {
  const plan = store.state.settings.windowPlan;
  if (!plan || plan.permanent) return ''; // once the windows are kept, there is no experiment to show
  const r = evaluateWindowPlan({ sleeps: store.state.sleeps, plan, now });
  const st = r.stats;
  const line = st.naps
    ? `${st.naps} ${st.naps === 1 ? 'nap' : 'naps'} so far, about ${fmtDuration(st.avgLen)} on average. Settling: ${st.settle.easy} easy, ${st.settle.slow} took a while, ${st.settle.failed} failed transfers. Woke: ${st.mood.happy} happy, ${st.mood.fussy} fussy${st.mood.unrecorded ? `, ${st.mood.unrecorded} not noted` : ''}.`
    : 'No naps logged in the experiment yet.';
  if (!r.finished) {
    return `
    <section class="card" id="experiment">
      <h2>Wake window experiment<span class="aside">day ${r.day} of ${r.days}</span></h2>
      <p class="small">${esc(line)}</p>
      <p class="muted small">Keep using these windows. After each nap tap <b>How did it go?</b> to note how she settled and woke. Napberry reviews it after day ${r.days} and changes nothing before then.</p>
      <div class="links"><button type="button" class="link" data-action="plan-keep">Keep these windows for good</button></div>
    </section>`;
  }
  return `
    <section class="card" id="experiment">
      <h2>Wake window experiment<span class="aside">${r.days} days done</span></h2>
      <p class="small">${esc(line)}</p>
      ${r.advice.map((a) => `<p class="small" style="margin-top:8px">${esc(a)}</p>`).join('')}
      <p class="muted small" style="margin-top:8px">This is general guidance, not medical advice, and nothing changes unless you change it.</p>
      <div class="dialog-actions"><button type="button" class="btn" data-action="plan-keep">Keep these windows</button></div>
      <div class="dialog-actions">
        <button type="button" class="btn secondary" data-action="plan-restart">Run 3 more days</button>
        <button type="button" class="btn secondary" data-action="tab" data-tab="settings">Edit the windows</button>
      </div>
    </section>`;
}

function viewToday() {
  const now = Date.now();
  const p = prediction(now);
  const log = todayLog(now);
  const out = [];

  if (p.mode === 'asleep') {
    const night = p.kind === 'night';
    const lines = night
      ? p.wakeRange
        ? []
        : [`Usually wakes around ${fmtClock(p.expectedWake)}.`]
      : [`Nap ${p.napNumber} usually runs about ${fmtDuration(p.typicalLen)}${p.capped ? '' : `, so around ${fmtClock(p.expectedWake)}`}.`];
    lines.push(...(p.notes ?? []));
    const expect = lines.map((l) => esc(l)).join('<br>');
    out.push(`
      <section class="hero asleep" aria-label="Sleep in progress">
        <div class="eyebrow">${night ? 'Night sleep' : 'Napping'} since ${fmtClock(p.since)}</div>
        <div class="big">${fmtDuration(p.elapsed)}</div>
        <p class="sub">${expect}</p>
        <div class="cta"><button type="button" class="btn on-hero" data-action="wake">Wake up</button></div>
        <div class="links">
          <button type="button" class="link" data-action="wake-at">Woke up earlier…</button>
          ${night || !store.ongoing ? '' : `<button type="button" class="link" data-action="settle" data-id="${esc(store.ongoing.id)}">How did it go?</button>`}
        </div>
      </section>`);
    out.push(viewRecoveryCard(p));
    if (p.after?.length) {
      out.push(`<section class="card"><h2>After waking</h2>${p.nap ? `<p class="muted small" style="margin:-4px 0 6px">${esc(napLine(p))}</p>` : ''}<ul class="rows">${planRows(p.after)}</ul></section>`);
    }
  } else if (p.mode === 'awake') {
    const { next } = p;
    const t = timing(next, now);
    const isNap = next.kind === 'nap';
    out.push(`
      <section class="hero" aria-label="Next sleep">
        <div class="eyebrow">Awake for ${fmtDuration((now - p.awakeSince) / MIN)} · since ${fmtClock(p.awakeSince)}${p.napsSoFar ? ` · ${p.napsSoFar} ${p.napsSoFar === 1 ? 'nap' : 'naps'} so far` : ''}</div>
        <div class="label">${isNap ? (next.bridge ? 'Next nap · short bridge nap' : 'Next nap') : 'Bedtime'}</div>
        <div class="big">${fmtClock(next.at)}</div>
        <p class="status ${t.late ? 'late' : ''}">${t.text}</p>
        ${
          next.routineAt != null
            ? `<p class="sub">Start the ${isNap ? 'nap' : 'bedtime'} routine at ${fmtClock(next.routineAt)}</p><p class="sub">Sooner if she shows clear sleepy cues</p>`
            : `<p class="sub">Sweet spot ${fmtClock(next.earliest)} – ${fmtClock(next.latest)}</p>
        ${isNap && next.watchFrom && now < next.watchFrom ? `<p class="sub">Watch for sleepy cues from ${fmtClock(next.watchFrom)}</p>` : ''}`
        }
        <div class="cta"><button type="button" class="btn on-hero" data-action="start" data-kind="${isNap ? 'nap' : 'night'}">${isNap ? 'Start nap' : 'Start bedtime'}</button></div>
        <div class="links">
          <button type="button" class="link" data-action="start-at" data-kind="${isNap ? 'nap' : 'night'}">Started earlier…</button>
          ${p.prevKind === 'nap' && lastDone() ? `<button type="button" class="link" data-action="settle" data-id="${esc(lastDone().id)}">How did the last nap go?</button>` : ''}
          ${isNap && now < next.earliest - 5 * MIN ? '<button type="button" class="link" data-action="start-early">Fell asleep early</button>' : ''}
          <button type="button" class="link" data-action="start" data-kind="${isNap ? 'night' : 'nap'}">${isNap ? 'Log night sleep instead' : 'Log a nap instead'}</button>
        </div>
      </section>
      <details class="card" id="why" ${ui.whyOpen ? 'open' : ''}>
        <summary>Why ${fmtClock(next.at)}?</summary>
        <ul>${p.reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
        <p class="muted small" style="margin-top:10px">${basisChip(p)}</p>
      </details>
      ${viewRecoveryCard(p)}
      <section class="card"><h2>Today's plan</h2>${p.nap ? `<p class="muted small" style="margin:-4px 0 6px">${esc(napLine(p))}</p>` : ''}<ul class="rows">${planRows([next, ...p.later])}</ul></section>`);
  } else if (p.mode === 'night-awake') {
    out.push(`
      <section class="hero" aria-label="Night waking">
        <div class="eyebrow">Awake since ${fmtClock(p.awakeSince)}</div>
        <div class="label">Night waking</div>
        <p class="sub" style="margin-top:8px">Start a sleep when baby goes back down. Day naps are suggested once the morning starts.</p>
        <div class="cta"><button type="button" class="btn on-hero" data-action="start" data-kind="night">Back to sleep</button></div>
        <div class="links"><button type="button" class="link" data-action="start-at" data-kind="night">Started earlier…</button></div>
      </section>`);
  } else {
    const stale = p.mode === 'stale';
    out.push(`
      <section class="card empty">
        <h2>${stale ? 'Catch up the log' : `Welcome, ${esc(store.state.baby.name)}`}</h2>
        <p class="muted">${
          stale
            ? `The last logged sleep ended ${fmtRelative(p.lastEnd, now)}, so there's nothing to predict from yet. Add what you missed, or start a sleep now.`
            : `Bring over your Huckleberry history so suggestions start out personalised, or just start logging.`
        }</p>
        ${stale ? '' : '<button type="button" class="btn" data-action="pick-csv">Import Huckleberry CSV</button>'}
        <button type="button" class="btn ${stale ? '' : 'secondary'}" data-action="start" data-kind="nap">Start nap</button>
        <button type="button" class="btn secondary" data-action="add">Add a past sleep</button>
      </section>`);
  }

  out.push(viewGrowthCard(now));
  out.push(viewExperimentCard(now));
  out.push(`
    <section class="card">
      <h2>Today so far<span class="aside">${log.length ? '' : 'nothing logged'}</span></h2>
      ${log.length ? `<ul class="rows">${log.map((s) => sleepRow(s, now, startOfDay(now))).join('')}</ul>` : ''}
      <button type="button" class="link" data-action="add">+ Add a past sleep</button>
      ${p.strain?.relaxed || p.mode === 'empty' || p.mode === 'stale' ? '' : '<button type="button" class="link" data-action="rough-day">Rough day? Be flexible today</button>'}
    </section>`);
  return out.join('');
}

function viewHistory() {
  const now = Date.now();
  const groups = groupByDay(store.state.sleeps, now);
  if (!groups.length) {
    return `<section class="card empty"><h2>No sleep logged yet</h2><p class="muted">Logged naps show up here, grouped by day.</p>
      <button type="button" class="btn" data-action="pick-csv">Import Huckleberry CSV</button></section>`;
  }
  const shown = groups.slice(0, ui.historyDays);
  const sleepCount = store.state.sleeps.length;
  return `
    <div class="day-head"><span class="muted small">${num(sleepCount)} sleeps logged</span>
      <button type="button" class="link" style="color:var(--accent)" data-action="add">+ Add</button></div>
    ${shown
      .map(
        (g) => `
      <section class="card">
        <div class="day-head"><h2>${dayLabel(g.date, now)}</h2>
          <span class="muted small">${g.napCount} ${g.napCount === 1 ? 'nap' : 'naps'} · ${fmtDuration(g.napMinutes)}${g.nightMinutes ? ` · night ${fmtDuration(g.nightMinutes)}` : ''}</span></div>
        <ul class="rows">${g.items.map((s) => sleepRow(s, now, g.date)).join('')}</ul>
      </section>`,
      )
      .join('')}
    ${groups.length > shown.length ? `<button type="button" class="btn secondary" data-action="more-history">Show earlier days (${groups.length - shown.length} more)</button>` : ''}`;
}

function viewSyncCard() {
  if (!sync.enabled) {
    return `
    <section class="card">
      <h2>Sync between phones</h2>
      <p class="muted small">Share the baby profile and every nap across both parents' phones, stored in your own free Supabase project. One-time setup; the steps are in the README.</p>
      <form id="sync-setup">
        <label class="field"><span>Project URL</span><input type="url" name="url" placeholder="https://abcdxyz.supabase.co" autocomplete="off" autocapitalize="off" spellcheck="false" required></label>
        <label class="field"><span>Publishable key</span><input type="text" name="key" placeholder="sb_publishable_…" autocomplete="off" autocapitalize="off" spellcheck="false" required></label>
        <p class="error" hidden></p>
        <button class="btn" style="margin-top:14px">Turn on sync</button>
      </form>
    </section>`;
  }
  return `
    <section class="card">
      <h2>Sync between phones</h2>
      <p class="small" id="sync-status" role="status">${esc(syncLabel())}</p>
      <p class="muted small" style="margin:8px 0 12px">Send this invite to the other phone. Opening it, or pasting it on Napberry's welcome screen, sets up the same baby and sleep log. Anyone who has the invite can see and edit your data, so only share it with people you trust.</p>
      <div class="dialog-actions" style="margin-top:0">
        <button type="button" class="btn" data-action="share-invite">Share invite</button>
        <button type="button" class="btn secondary" data-action="copy-invite">Copy</button>
      </div>
      <div class="dialog-actions">
        <button type="button" class="btn secondary" data-action="sync-now">Sync now</button>
        <button type="button" class="btn danger" data-action="sync-off">Turn off here</button>
      </div>
    </section>`;
}


const clockOf = (minutes) => fmtMinutesAsClock(minutes);

function shiftStatus(sh, goalMin) {
  if (!sh) return '';
  if (sh.reached) return `Reached ${clockOf(goalMin)}. Napberry will keep landing there.`;
  const steps = `${sh.stepsLeft} ${sh.stepsLeft === 1 ? 'step' : 'steps'}`;
  return (
    `Today's target is ${clockOf(sh.targetMin)}, ${steps} (${sh.step} min each) from ${clockOf(goalMin)}. ` +
    `${sh.hits} of ${sh.hold} days on target before the next step.` +
    (sh.eased ? ' Eased back a little because the last few days were off target.' : '')
  );
}

const paceOptions = (current) =>
  Object.values(PACES)
    .map((pc) => `<option value="${pc.key}" ${pc.key === (current ?? DEFAULT_PACE) ? 'selected' : ''}>${pc.blurb}</option>`)
    .join('');

function viewScheduleCard() {
  const { settings, sleeps } = store.state;
  const p = prediction();
  const active = settings.priority && PRIORITIES[settings.priority] ? settings.priority : 'protect';
  const bedGoal = settings.bedtime ? parseHHMM(settings.bedtime) : null;
  const wakeGoal = settings.wake ? parseHHMM(settings.wake.time) : null;

  const bedHint = bedGoal != null
    ? 'Naps and the late afternoon are shaped to land here.'
    : `Not chosen: using about ${clockOf(p.bedtimeMin)}, ${p.bedtime.source === 'learned' ? 'where it has been lately' : 'typical for her age'}.`;

  const bedGradual = Boolean(settings.bedtime && settings.bedShift);
  const wakeGradual = Boolean(settings.wake && settings.wakeShift);
  const bedFrom = settings.bedShift?.fromMin ?? ui.prevBedtime ?? recentBedtime(sleeps) ?? p.bedtimeMin;
  const wakeFrom = settings.wakeShift?.fromMin ?? recentWake(sleeps) ?? wakeGoal ?? 8 * 60;

  return `
    <section class="card" id="schedule">
      <h2>Schedule</h2>
      <fieldset class="priority">
        <legend class="muted small">What matters most</legend>
        ${Object.values(PRIORITIES)
          .map(
            (pr) => `<label class="opt"><input type="radio" name="priority" value="${pr.key}" ${pr.key === active ? 'checked' : ''}>
              <span><b>${esc(pr.label)}</b><br><span class="muted small">${esc(pr.blurb)}</span></span></label>`,
          )
          .join('')}
      </fieldset>

      <h3>Bedtime</h3>
      <div class="grid2">
        <label class="field"><span>Desired bedtime</span><input type="time" data-s="bed-time" value="${settings.bedtime ?? ''}"></label>
        <div class="field"><span>&nbsp;</span><button type="button" class="btn secondary small" data-action="clear-bed" ${settings.bedtime ? '' : 'disabled'}>Learn it</button></div>
      </div>
      <p class="muted small" id="bedtime-hint">${esc(bedHint)}</p>
      ${
        settings.bedtime
          ? `<label class="check"><input type="checkbox" data-s="bed-gradual" ${bedGradual ? 'checked' : ''}> <span>Move there gradually instead of all at once</span></label>
             ${
               bedGradual
                 ? `<div class="grid2 stack">
                      <label class="field"><span>Pace</span><select data-s="bed-pace">${paceOptions(settings.bedShift.pace)}</select></label>
                      <label class="field"><span>Starting from</span><input type="time" data-s="bed-from" value="${toHHMM(bedFrom % 1440)}"></label>
                    </div>
                    <p class="muted small">Starting from is where bedtime has been lately. Change it if that isn't right and the steps will start there.</p>
                    <p class="small" id="bed-shift-status">${esc(shiftStatus(p.bedtime.shift, bedGoal))}</p>`
                 : ''
             }`
          : ''
      }

      <h3>Morning wake</h3>
      <div class="grid2">
        <label class="field"><span>Target wake time</span><input type="time" data-s="wake-time" value="${settings.wake?.time ?? ''}"></label>
        <label class="field"><span>Range</span><select data-s="wake-range" ${settings.wake ? '' : 'disabled'}>${RANGES.map((r) => `<option value="${r}" ${r === (settings.wake?.range ?? 30) ? 'selected' : ''}>± ${r} min</option>`).join('')}</select></label>
      </div>
      <p class="muted small">${
        settings.wake
          ? `Anything from ${clockOf(wakeGoal - settings.wake.range)} to ${clockOf(wakeGoal + settings.wake.range)} is fine. If she sleeps past that, Napberry will say when to wake her to protect bedtime rather than pushing the day later.`
          : 'Optional. Say when you would like her up, and how much either side is fine.'
      }</p>
      ${
        settings.wake
          ? `<label class="check"><input type="checkbox" data-s="wake-gradual" ${wakeGradual ? 'checked' : ''}> <span>Work toward it gradually</span></label>
             ${
               wakeGradual
                 ? `<div class="grid2 stack">
                      <label class="field"><span>Pace</span><select data-s="wake-pace">${paceOptions(settings.wakeShift.pace)}</select></label>
                      <label class="field"><span>Starting from</span><input type="time" data-s="wake-from" value="${toHHMM(wakeFrom % 1440)}"></label>
                    </div>
                    <p class="small" id="wake-shift-status">${esc(p.wake?.shift ? shiftStatus(p.wake.shift, wakeGoal) : '')}</p>`
                 : ''
             }
             <button type="button" class="link" data-action="clear-wake">Remove wake target</button>`
          : ''
      }
      <p class="muted small" style="margin-top:12px">Naps themselves aren't a goal. A nap count is shown for information only, and Napberry keeps suggesting naps until another one no longer makes sense before bedtime.</p>
    </section>`;
}

/** Shown (and the Settings tab gets a dot) until the Supabase script has been re-run. */
/** "Naps today: 2h 5m so far, about 3h 10m planned (goal 3h–4h)" on the family's wake-window plan. */
function napLine(p) {
  if (!p?.nap) return '';
  const { done, projected, goal } = p.nap;
  return `Naps today: ${fmtDuration(done)} so far, about ${fmtDuration(projected)} planned (goal ${fmtDuration(goal.min)}–${fmtDuration(goal.max)})`;
}

const growthNow = () => {
  const { baby, settings } = store.state;
  return baby && settings.windowPlan ? growthStep({ plan: settings.windowPlan, birth: baby.birth, now: Date.now() }) : null;
};
const windowsText = (plan) => `${plan.windows.join(', ')}, then ${plan.final.min}–${plan.final.max} minutes`;
const signed = (m) => `${m > 0 ? '+' : '−'}${fmtDuration(Math.abs(m))}`;

/** What growing up would change right now, in words. */
function growthSummary(plan, step) {
  const next = applyGrowth(plan, step);
  const parts = [];
  if (step.windowDelta) parts.push(`wake windows ${signed(step.windowDelta)} each (${windowsText(next)})`);
  if (step.napDelta) parts.push(`nap goal ${signed(step.napDelta)} (${fmtDuration(next.napMin)}–${fmtDuration(next.napMax)} a day)`);
  return parts.join(' and ');
}

/** "As she grows": how the plan follows her age, and what is typical at each age. */
function viewGrowSettings(plan) {
  const step = growthNow();
  if (!step) return '';
  const mode = plan.grow ?? 'suggest';
  const age = fmtAge(step.age);
  const status = step.beyond
    ? `She is past ${LAST_MONTH} months, where this guide ends, so nothing more will be suggested. A move to one nap is a bigger change than shifting windows.`
    : step.due
      ? `At ${age} the typical window has moved on from the age these were set for: ${growthSummary(plan, step)}.`
      : `Her windows are in line with what is typical at ${age} (about ${fmtDuration(step.profile.window)} on average, usually ${step.profile.naps[0] === step.profile.naps[1] ? step.profile.naps[0] : `${step.profile.naps[0]} to ${step.profile.naps[1]}`} naps).`;
  const opt = (value, label) => `<option value="${value}" ${mode === value ? 'selected' : ''}>${label}</option>`;
  const rows = AGE_TABLE.map(
    (r) =>
      `<tr><td>${r.month} mo</td><td>${fmtDuration(r.window)}</td><td>${fmtDuration(r.nap[0])}–${fmtDuration(r.nap[1])}</td><td>${r.naps[0] === r.naps[1] ? r.naps[0] : `${r.naps[0]}–${r.naps[1]}`}</td></tr>`,
  ).join('');
  return `
      <label class="field"><span>As she grows</span><select data-p="grow">
        ${opt('suggest', 'Suggest new windows')}${opt('auto', 'Update automatically')}${opt('off', 'Leave them alone')}
      </select></label>
      <p class="small">${esc(status)}</p>
      ${step.due && !step.beyond ? `<div class="dialog-actions" style="margin-top:0"><button type="button" class="btn secondary" data-action="grow-apply">Update the windows now</button></div>` : ''}
      <details class="small" style="margin-top:10px">
        <summary>What is typical at each age</summary>
        <table class="agetable"><thead><tr><th>Age</th><th>Wake window</th><th>Nap time</th><th>Naps</th></tr></thead><tbody>${rows}</tbody></table>
        <p class="muted small">Middles of the ranges in published guides, which differ from each other, so treat them as a guide. The plan keeps her own windows and moves them by the change in the typical window. Total sleep for 4–12 months is 12–16 hours a day including naps, and bedtime is usually 6:30–8:00 PM. Sources: ${SOURCES.map(([label, url]) => `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(label)}</a>`).join('; ')}.</p>
      </details>`;
}

/** Today: she has grown into new typical windows; one tap to follow. */
function viewGrowthCard(now) {
  const plan = store.state.settings.windowPlan;
  if (!plan || (plan.grow ?? 'suggest') !== 'suggest' || (plan.growSnooze ?? 0) > now) return '';
  const step = growthNow();
  if (!step?.due || step.beyond) return '';
  return `
    <section class="card" id="growth">
      <h2>Growing up<span class="aside">${esc(fmtAge(step.age))}</span></h2>
      <p class="small">${esc(store.state.baby.name)} has grown into new typical windows. Suggested: ${esc(growthSummary(plan, step))}.</p>
      <p class="muted small">Her windows keep their own shape and just move with her age. Bedtime stays as you set it.</p>
      <div class="dialog-actions">
        <button type="button" class="btn" data-action="grow-apply">Update her windows</button>
        <button type="button" class="btn secondary" data-action="grow-snooze">Not yet</button>
      </div>
    </section>`;
}

/** With "update automatically" on, take any growth step that is due. */
function autoGrow() {
  const plan = store.state.settings.windowPlan;
  if (!plan || plan.grow !== 'auto') return;
  const step = growthNow();
  if (!step?.due || step.beyond) return;
  store.setSettings({ windowPlan: applyGrowth(plan, step) });
  toast(`Updated ${store.state.baby.name}'s windows for ${fmtAge(step.age)}: ${growthSummary(plan, step)}.`);
}

// What starting the experiment also sets: the bedtime and morning wake the plan was made for.
const PLAN_BEDTIME = '20:00';
const PLAN_WAKE = { time: '07:30', range: 30 };

/** The family's own wake windows: a description and one tap to start, or the numbers to edit. */
function viewWindowPlanCard() {
  const plan = store.state.settings.windowPlan;
  const name = esc(store.state.baby?.name || 'baby');
  const d = DEFAULT_WINDOW_PLAN;
  if (!plan) {
    return `
    <section class="card" id="windowplan">
      <h2>Wake window plan</h2>
      <p class="muted small">Set your own wake windows instead of having Napberry learn them. It plans the day from them, recalculates after every actual nap, and after 3 days reviews how settling, nap length and mood went before suggesting any change.</p>
      <ul class="small steps">
        <li>Wake windows of ${d.windows.join(', ')} minutes, then a final window of ${d.final.min}–${d.final.max}.</li>
        <li>Aim for ${fmtDuration(d.napMin)}–${fmtDuration(d.napMax)} of naps a day, however many naps that takes (not a nap count).</li>
        <li>Bedtime never later than ${fmtMinutesAsClock(DEFAULT_LATEST_BED)}. A bridge nap, if one is needed, is 15–25 minutes.</li>
        <li>The windows grow with her: Napberry suggests new ones as she gets older.</li>
        <li>Start the routine ${d.lead} minutes before the predicted sleep.</li>
        <li>Bedtime ${fmtMinutesAsClock(parseHHMM(PLAN_BEDTIME))} and morning wake ${fmtMinutesAsClock(parseHHMM(PLAN_WAKE.time))} (±${PLAN_WAKE.range} minutes). Starting sets these too.</li>
      </ul>
      <button type="button" class="btn" data-action="plan-start">Start the ${d.trialDays}-day experiment</button>
    </section>`;
  }
  const w = (i) => plan.windows[Math.min(i, plan.windows.length - 1)];
  const target = parseHHMM(store.state.settings.bedtime ?? '');
  const bedBand = plan.bedFrom
    ? { from: plan.bedFrom, to: plan.bedTo }
    : target == null
      ? { from: '', to: '' }
      : { from: toHHMM(target - Math.min(plan.earlier, 30)), to: toHHMM(Math.max(DEFAULT_LATEST_BED, target)) };
  const field = (key, label, value, max = 240) =>
    `<label class="field"><span>${label}</span><input type="number" inputmode="numeric" min="0" max="${max}" step="5" data-p="${key}" value="${value}"></label>`;
  return `
    <section class="card" id="windowplan">
      <h2>Wake window plan</h2>
      <p class="muted small">Planning ${name}'s day from ${plan.permanent ? 'her wake windows' : 'these windows'}, in minutes awake. After every actual nap the next window starts from when she really woke. Bedtime and morning wake are in Schedule above.</p>
      ${plan.permanent ? '' : `<div class="dialog-actions" style="margin-top:0"><button type="button" class="btn" data-action="plan-keep">Keep these windows for good</button></div>`}
      <div class="grid2">${field('w0', 'Wake window 1', w(0))}${field('w1', 'Wake window 2', w(1))}</div>
      <div class="grid2">${field('w2', 'Wake window 3', w(2))}${field('w3', 'Wake window 4', w(3))}</div>
      <div class="grid2">${field('w4', 'Window 5 and after', w(4))}${field('lead', 'Routine starts (min before)', plan.lead, 30)}</div>
      <div class="grid2">${field('fmin', 'Final window from', plan.final.min)}${field('fmax', 'to', plan.final.max)}</div>
      <div class="grid2">${field('napMin', 'Nap goal from (min a day)', plan.napMin ?? 180, 480)}${field('napMax', 'to', plan.napMax ?? 240, 480)}</div>
      <p class="muted small">The aim is this much nap time in a day, however many naps that takes. A day that can't reach it before the latest bedtime says so, and no nap is ever cut short.</p>
      <div class="grid2">${field('earlier', 'Bedtime may be earlier by up to', plan.earlier, 180)}${field('flex', 'Later windows may bend by', plan.flex ?? 15, 30)}</div>
      <div class="grid2">
        <label class="field"><span>Earliest bedtime</span><input type="time" data-p="bedFrom" value="${esc(bedBand.from)}"></label>
        <label class="field"><span>Latest bedtime</span><input type="time" data-p="bedTo" value="${esc(bedBand.to)}"></label>
      </div>
      <p class="muted small">Bedtime is held between these, as close to your desired bedtime as it can be, even if that means a shorter last stretch awake. The latest is firm. Left as they are, the earliest is 30 minutes before the desired bedtime in Schedule above and the latest is ${fmtMinutesAsClock(DEFAULT_LATEST_BED)}.</p>
      <p class="muted small">With <b>Protect bedtime</b> chosen in Schedule above (it is unless you pick another), later windows bend by up to that many minutes so bedtime lands within about 15 minutes of your target, and bedtime never lands more than 30 minutes early. The window she is in right now is never bent. Set it to 0 to always follow your windows exactly.</p>
      ${viewGrowSettings(plan)}
      <div class="dialog-actions">
        <button type="button" class="btn secondary" data-action="plan-restart">${plan.permanent ? `Test new windows for ${plan.trialDays} days` : `Restart the ${plan.trialDays}-day experiment`}</button>
        <button type="button" class="btn danger" data-action="plan-off">Turn off</button>
      </div>
    </section>`;
}

/** Read the plan's fields and save them, unless the numbers don't make sense. */
function savePlan() {
  const cur = store.state.settings.windowPlan;
  if (!cur) return;
  const val = (key) => Number(document.querySelector(`#windowplan [data-p="${key}"]`)?.value);
  const candidate = {
    ...cur,
    windows: [val('w0'), val('w1'), val('w2'), val('w3'), val('w4')],
    final: { min: val('fmin'), max: val('fmax') },
    lead: val('lead'),
    earlier: val('earlier'),
    flex: val('flex'),
    napMin: val('napMin'),
    napMax: val('napMax'),
    grow: document.querySelector('#windowplan [data-p="grow"]')?.value ?? cur.grow ?? 'suggest',
  };
  // The bedtime window is only stored when it differs from "30 minutes either side of the desired bedtime".
  const from = document.querySelector('#windowplan [data-p="bedFrom"]')?.value ?? '';
  const to = document.querySelector('#windowplan [data-p="bedTo"]')?.value ?? '';
  const target = parseHHMM(store.state.settings.bedtime ?? '');
  const isDefault = target != null && from === toHHMM(target - Math.min(candidate.earlier, 30)) && to === toHHMM(Math.max(DEFAULT_LATEST_BED, target));
  delete candidate.bedFrom;
  delete candidate.bedTo;
  if (from && to && !isDefault) {
    if (from >= to) {
      toast('The earliest bedtime has to be before the latest.');
      return;
    }
    candidate.bedFrom = from;
    candidate.bedTo = to;
  }
  const clean = cleanSettingsPatch({ windowPlan: candidate }).windowPlan;
  if (!clean) {
    toast('Check the numbers: windows are 30 to 240 minutes, and each "from" needs to be no bigger than its "to".');
    return;
  }
  store.setSettings({ windowPlan: clean });
}

/** Nap alerts: setup steps until the family's Supabase project is ready, then a switch for this phone. */
function viewAlertsCard() {
  const intro = 'Get a notification on this phone when a nap sweet spot starts, even with Napberry closed.';
  if (!sync.enabled) {
    return `
    <section class="card" id="alerts">
      <h2>Nap alerts</h2>
      <p class="muted small">${intro} Alerts are sent from your own Supabase project, so turn on sync above first.</p>
    </section>`;
  }
  const a = alerts.state;
  const note = a.message ? `<p class="small" role="status" style="margin-top:10px">${esc(a.message)}</p>` : '';
  const sqlEditor = sync.sqlEditorUrl();
  const functions = sync.functionsUrl();
  const link = (href, label) => (href ? `<a class="btn secondary" href="${esc(href)}" target="_blank" rel="noopener">${label}</a>` : '');

  if (a.phase === 'checking') {
    return `<section class="card" id="alerts"><h2>Nap alerts</h2><p class="muted small">${intro}</p><p class="small" role="status">Checking your Supabase project…</p>${note}</section>`;
  }
  if (a.phase === 'needs-db') {
    return `
    <section class="card" id="alerts">
      <h2>Nap alerts: setup, step 1 of 2</h2>
      <p class="muted small">${intro} It needs a one-time setup in your Supabase project (about 10 minutes, ideally on a computer). First, the database part:</p>
      <ol class="small steps">
        <li>Tap <b>Copy the alerts SQL</b>.</li>
        <li>Open your project's <b>SQL Editor</b>, paste it all (nothing to edit), and press <b>Run</b>.</li>
        <li>Come back here and tap <b>Check again</b>.</li>
      </ol>
      <div class="dialog-actions">
        <button type="button" class="btn" data-action="copy-push-sql">Copy the alerts SQL</button>
        ${link(sqlEditor, 'Open SQL Editor')}
      </div>
      <div class="dialog-actions"><button type="button" class="btn secondary" data-action="alerts-check">Check again</button></div>
      ${note}
    </section>`;
  }
  if (a.phase === 'needs-function') {
    return `
    <section class="card" id="alerts">
      <h2>Nap alerts: setup, step 2 of 2</h2>
      <p class="muted small">The database part is done. Now the small function that sends the notifications:</p>
      <ol class="small steps">
        <li>Tap <b>Copy the function code</b>. This is different from the SQL in step 1: it starts with <code>//</code>.</li>
        <li>In Supabase open <b>Edge Functions</b>, choose <b>Deploy a new function</b>, then <b>Via Editor</b>.</li>
        <li>Delete the sample code, paste, and name the function exactly <b>napberry-push</b> (all lowercase). Press <b>Deploy</b>.</li>
        <li>Open the function's settings and turn <b>off</b> "Verify JWT" (the schedule calls it with its own secret instead).</li>
        <li>Wait a minute, then tap <b>Check again</b>. If this step doesn't clear, see "Nap alerts" in the README.</li>
      </ol>
      <div class="dialog-actions">
        <button type="button" class="btn" data-action="copy-push-fn">Copy the function code</button>
        ${link(functions, 'Open Edge Functions')}
      </div>
      <div class="dialog-actions"><button type="button" class="btn secondary" data-action="alerts-check">Check again</button></div>
      ${note}
    </section>`;
  }
  if (a.phase === 'ready' || a.phase === 'on') {
    const unsupported = {
      'ios-install': 'On iPhone, notifications only work for apps on the Home Screen. In Safari tap Share, then <b>Add to Home Screen</b>, open Napberry from that icon, and come back to this screen.',
      'ios-old': 'Notifications for Home Screen apps need iOS 16.4 or newer. Update iOS, then come back to this screen.',
      unsupported: "This browser can't receive notifications from Napberry. On Android, try Chrome.",
    }[a.support];
    if (a.phase === 'ready' && unsupported) {
      return `<section class="card" id="alerts"><h2>Nap alerts</h2><p class="muted small">${intro}</p><p class="small">${unsupported}</p>${note}</section>`;
    }
    if (a.phase === 'ready') {
      return `
    <section class="card" id="alerts">
      <h2>Nap alerts</h2>
      <p class="muted small">${intro} Every phone chooses for itself, and they all share one schedule: when anyone logs a wake-up, each phone that has alerts on is told when the sweet spot starts.</p>
      <button type="button" class="btn" data-action="alerts-on" ${a.busy ? 'disabled' : ''}>Turn on nap alerts</button>
      ${note}
    </section>`;
    }
    return `
    <section class="card" id="alerts">
      <h2>Nap alerts</h2>
      <p class="small" role="status">Nap alerts are <b>on</b> for this phone. It will be notified when a nap sweet spot starts, and not while ${esc(store.state.baby?.name || 'baby')} is asleep.</p>
      <div class="dialog-actions">
        <button type="button" class="btn secondary" data-action="alerts-test" ${a.busy ? 'disabled' : ''}>Test alert</button>
        <button type="button" class="btn danger" data-action="alerts-off" ${a.busy ? 'disabled' : ''}>Turn off here</button>
      </div>
      ${note}
    </section>`;
  }
  return '';
}

function viewDbNotice() {
  if (!sync.dbOutdated) return '';
  const editor = sync.sqlEditorUrl();
  return `
    <section class="card notice" id="db-notice" role="status">
      <h2>One-time database update</h2>
      <p class="small">Your Supabase database is a version behind. Everything still works, but "fell asleep early" notes can't sync between phones until it's updated. It takes about a minute and keeps all your data:</p>
      <ol class="small steps">
        <li>Tap <b>Copy the SQL</b>.</li>
        <li>Open your Supabase project's <b>SQL Editor</b> (the button below).</li>
        <li>Paste, then press <b>Run</b>.</li>
      </ol>
      <div class="dialog-actions">
        <button type="button" class="btn" data-action="copy-sql">Copy the SQL</button>
        ${editor ? `<a class="btn secondary" href="${esc(editor)}" target="_blank" rel="noopener">Open SQL Editor</a>` : ''}
      </div>
      <p class="muted small" style="margin-top:10px">This notice goes away by itself once it's done.</p>
    </section>`;
}

function viewSettings() {
  const { baby, sleeps } = store.state;
  return `
    ${viewDbNotice()}
    <section class="card">
      <h2>Baby</h2>
      <label class="field"><span>Name</span><input type="text" data-setting="name" value="${esc(baby.name)}" autocomplete="off"></label>
      <label class="field"><span>Birth date</span><input type="date" data-setting="birth" value="${toInputValue(baby.birth).slice(0, 10)}" max="${toInputValue(Date.now()).slice(0, 10)}"></label>
    </section>

    ${viewScheduleCard()}

    ${viewWindowPlanCard()}

    ${viewSyncCard()}

    ${viewAlertsCard()}

    <section class="card">
      <h2>Import from Huckleberry</h2>
      <p class="muted small" style="margin-bottom:12px">Export your data from Huckleberry as a CSV, then choose the file here. You'll see a summary before anything is added, and re-importing never creates duplicates.</p>
      <button type="button" class="btn" data-action="pick-csv">Choose CSV file…</button>
    </section>

    <section class="card">
      <h2>Backup &amp; sharing</h2>
      <p class="muted small" style="margin-bottom:12px">A file copy of everything on this phone, for safekeeping or moving to another phone without sync. Importing merges, so nothing is overwritten.</p>
      <div class="dialog-actions" style="margin-top:0">
        <button type="button" class="btn secondary" data-action="export-json">Export</button>
        <button type="button" class="btn secondary" data-action="pick-json">Import backup</button>
      </div>
    </section>

    <section class="card">
      <h2>Erase everything</h2>
      <p class="muted small" style="margin-bottom:12px">Removes ${num(sleeps.length)} logged sleeps and the baby profile from this phone${sync.enabled ? ' and turns sync off here. The synced copy is not deleted, and you can rejoin with the invite' : ''}.</p>
      <button type="button" class="btn danger" data-action="reset">Erase all data</button>
    </section>

    <p class="muted small">Napberry gives general guidance based on typical wake windows and your baby's own pattern. It isn't medical advice. Always follow your baby's cues and your pediatrician's guidance.</p>`;
}

/* ------------------------------------------------------------------ */
/* Dialogs                                                             */
/* ------------------------------------------------------------------ */

function showDialog(html, onSubmit) {
  const d = $('dialog');
  d.innerHTML = html;
  d.onsubmit = (e) => {
    e.preventDefault();
    onSubmit?.(new FormData(e.target), e.submitter);
  };
  d.onclick = (e) => {
    if (e.target === d) d.close();
  };
  if (!d.open) d.showModal();
}

function closeDialog() {
  const d = $('dialog');
  if (d.open) d.close();
}

function dialogError(msg) {
  const el = $('dialog').querySelector('.error');
  if (el) {
    el.textContent = msg;
    el.hidden = false;
  }
}

const kindSeg = (kind) => `
  <div class="seg" role="radiogroup" aria-label="Type">
    <label><input type="radio" name="kind" value="nap" ${kind === 'nap' ? 'checked' : ''}><span>Nap</span></label>
    <label><input type="radio" name="kind" value="night" ${kind === 'night' ? 'checked' : ''}><span>Night</span></label>
  </div>`;

/** How she settled for a sleep: easily (nothing is saved), it took a while, or several failed transfers. */
const settleSeg = (value) => `
  <div class="seg" role="radiogroup" aria-label="How she settled">
    <label><input type="radio" name="settle" value="0" ${value ? '' : 'checked'}><span>Easily</span></label>
    <label><input type="radio" name="settle" value="1" ${value === 1 ? 'checked' : ''}><span>Took a while</span></label>
    <label><input type="radio" name="settle" value="2" ${value === 2 ? 'checked' : ''}><span>Failed transfers</span></label>
  </div>`;

const moodSeg = (value) => `
  <div class="seg" role="radiogroup" aria-label="How she woke">
    <label><input type="radio" name="mood" value="" ${value ? '' : 'checked'}><span>Not noted</span></label>
    <label><input type="radio" name="mood" value="happy" ${value === 'happy' ? 'checked' : ''}><span>Happy</span></label>
    <label><input type="radio" name="mood" value="fussy" ${value === 'fussy' ? 'checked' : ''}><span>Fussy</span></label>
  </div>`;

const cutCheck = (checked) =>
  `<label class="check"><input type="checkbox" name="cut" ${checked ? 'checked' : ''}> <span>Cut short (woken or disturbed)</span></label>`;

/** The flags a dialog form describes, keeping what it doesn't ask about (like "fell asleep early"). Null if none. */
function flagsFrom(form, old) {
  const flags = { ...(old ?? {}) };
  delete flags.settle;
  delete flags.cut;
  delete flags.mood;
  const settle = Number(form.get('settle'));
  if (settle === 1 || settle === 2) flags.settle = settle;
  if (form.get('cut')) flags.cut = true;
  if (form.get('mood') === 'happy' || form.get('mood') === 'fussy') flags.mood = form.get('mood');
  return Object.keys(flags).length ? flags : null;
}

/** A quick note on the sleep in progress (or a finished one): how she settled, and whether it was cut short. */
function openSettle(id) {
  const s = store.state.sleeps.find((x) => x.id === id);
  if (!s) return;
  showDialog(
    `<form>
      <h2>How did it go?</h2>
      <p class="muted small">Several failed transfers or a long settle often mean a harder day, and Napberry gets more flexible when you say so. How she wakes also matters when you are testing wake windows.</p>
      <div class="field"><span>How did she settle?</span>${settleSeg(s.flags?.settle)}</div>
      ${s.end == null ? '' : `<div class="field"><span>How did she wake?</span>${moodSeg(s.flags?.mood)}</div>${cutCheck(s.flags?.cut)}`}
      <div class="dialog-actions">
        <button type="button" class="btn secondary" data-action="close">Cancel</button>
        <button class="btn">Save</button>
      </div>
    </form>`,
    (form) => {
      const saved = store.updateSleep(s.id, { flags: flagsFrom(form, s.flags) });
      closeDialog();
      toast(saved ? 'Noted' : "Couldn't save that");
    },
  );
}

/** Switch rough-day mode on, change why, or turn it off. */
function openRoughDay() {
  const { settings, sleeps } = store.state;
  const cur = activeRecovery(settings.recovery, sleeps, Date.now());
  showDialog(
    `<form>
      <h2>${cur ? 'Rough day' : 'Make today flexible'}</h2>
      <p class="muted small">After shots, an appointment, illness, travel or a day of broken naps she may need more sleep than a schedule allows. Napberry stops asking you to wake her to protect bedtime, lets naps run, and lets bedtime move. It switches off by itself once she wakes for the day tomorrow.</p>
      <div class="field"><span>What's going on? (optional)</span>
        ${REASONS.map((r) => `<label class="check"><input type="checkbox" name="reason" value="${r.key}" ${cur?.reasons?.includes(r.key) ? 'checked' : ''}> <span>${esc(r.label)}</span></label>`).join('')}
      </div>
      <div class="dialog-actions">
        <button type="button" class="btn secondary" data-action="close">Cancel</button>
        <button class="btn">${cur ? 'Save' : 'Turn on'}</button>
      </div>
      ${cur ? '<div class="dialog-actions" style="margin-top:10px"><button class="btn danger" name="act" value="off">Back to normal</button></div>' : ''}
    </form>`,
    (form, submitter) => {
      closeDialog();
      if (submitter?.value === 'off') return rough(null, 'Back to the usual plan');
      rough({ since: cur?.since ?? Date.now(), reasons: form.getAll('reason') }, 'Napberry will be flexible today');
    },
  );
}

function rough(recovery, message) {
  store.setSettings({ recovery });
  toast(message);
}

function openSleepEditor(id) {
  const existing = id ? store.state.sleeps.find((s) => s.id === id) : null;
  const now = Date.now();
  const s = existing ?? { kind: classifySleep(now - 60 * MIN, now - 1), start: now - 60 * MIN, end: now, notes: '' };
  const ongoing = existing && existing.end == null;
  showDialog(
    `<form>
      <h2>${existing ? 'Edit sleep' : 'Add a past sleep'}</h2>
      <label class="field"><span>Type</span>${kindSeg(s.kind)}</label>
      <label class="field"><span>Fell asleep</span><input type="datetime-local" name="start" value="${toInputValue(s.start)}" required></label>
      <label class="field"><span>Woke up${ongoing ? ' (leave empty while still asleep)' : ''}</span><input type="datetime-local" name="end" value="${s.end ? toInputValue(s.end) : ''}" ${ongoing ? '' : 'required'}></label>
      <label class="field"><span>Notes</span><input type="text" name="notes" value="${esc(s.notes)}" autocomplete="off"></label>
      <div class="field"><span>How did she settle?</span>${settleSeg(s.flags?.settle)}</div>
      <div class="field"><span>How did she wake?</span>${moodSeg(s.flags?.mood)}</div>
      ${cutCheck(s.flags?.cut)}
      <p class="error" hidden></p>
      <div class="dialog-actions">
        <button type="button" class="btn secondary" data-action="close">Cancel</button>
        <button class="btn">Save</button>
      </div>
      ${existing ? '<div class="dialog-actions" style="margin-top:10px"><button class="btn danger" name="act" value="delete">Delete this sleep</button></div>' : ''}
    </form>`,
    (form, submitter) => {
      if (existing && submitter?.value === 'delete') {
        if (!confirm('Delete this sleep?')) return;
        store.removeSleep(existing.id);
        closeDialog();
        toast('Deleted');
        return;
      }
      const start = fromInputValue(form.get('start'));
      const endRaw = form.get('end');
      const end = endRaw ? fromInputValue(endRaw) : null;
      if (start == null) return dialogError('Enter when baby fell asleep.');
      if (end == null && !ongoing) return dialogError('Enter when baby woke up.');
      if (end != null && end <= start) return dialogError('Wake-up has to be after the fall-asleep time.');
      if (end != null && end - start > 20 * 60 * MIN) return dialogError('That is longer than 20 hours. Check the dates.');
      if (start > Date.now() + 5 * MIN) return dialogError('That start time is in the future.');
      if (store.hasSleepAt(start, existing?.id)) return dialogError('Another sleep already starts at that minute.');
      const patch = { start, end, kind: form.get('kind'), notes: String(form.get('notes') || '').trim(), flags: flagsFrom(form, existing?.flags) };
      const saved = existing ? store.updateSleep(existing.id, patch) : store.addSleep(patch);
      if (!saved) return dialogError("Couldn't save that. Check the times.");
      closeDialog();
      toast('Saved');
    },
  );
}

const OFFSETS = [
  ['Now', 0],
  ['5 min ago', 5],
  ['10 min ago', 10],
  ['15 min ago', 15],
  ['30 min ago', 30],
];

const DEFAULT_AGO = 10; // "earlier" usually means a few minutes ago, so the time starts there and says so

/** Say how long ago the time in the dialog is, and mark the matching quick choice. */
function updateTimeAgo() {
  const d = $('dialog');
  const input = d.querySelector('input[name="at"]');
  const note = d.querySelector('#time-ago');
  if (!input || !note) return;
  const ms = fromInputValue(input.value);
  const now = Date.now();
  note.textContent = ms == null ? '' : ms > now + MIN ? "That's in the future." : `That's ${fmtRelative(ms, now)}.`;
  const ago = ms == null ? null : Math.round((now - ms) / MIN);
  d.querySelectorAll('.chips button').forEach((b) => {
    const on = ago != null && Number(b.dataset.minutes) === ago;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  });
}

function openTimeDialog({ title, hint, kind, onConfirm, validate }) {
  const value = toInputValue(Date.now() - DEFAULT_AGO * MIN);
  showDialog(
    `<form>
      <h2>${title}</h2>
      <p class="muted small">${hint} It starts at ${DEFAULT_AGO} minutes ago. Change it if that isn't right.</p>
      ${kind ? `<label class="field"><span>Type</span>${kindSeg(kind)}</label>` : ''}
      <label class="field"><span>Time</span><input type="datetime-local" name="at" value="${value}" required></label>
      <div class="chips">${OFFSETS.map(([label, m]) => `<button type="button" data-action="offset" data-minutes="${m}" class="${m === DEFAULT_AGO ? 'on' : ''}" aria-pressed="${m === DEFAULT_AGO}">${label}</button>`).join('')}</div>
      <p class="small" id="time-ago" role="status">That's ${DEFAULT_AGO} min ago.</p>
      <p class="error" hidden></p>
      <div class="dialog-actions">
        <button type="button" class="btn secondary" data-action="close">Cancel</button>
        <button class="btn">Confirm</button>
      </div>
    </form>`,
    (form) => {
      const at = fromInputValue(form.get('at'));
      if (at == null) return dialogError('Enter a time.');
      if (at > Date.now() + MIN) return dialogError("That time is in the future.");
      const problem = validate?.(at);
      if (problem) return dialogError(problem);
      closeDialog();
      onConfirm(at, form.get('kind'));
    },
  );
  updateTimeAgo();
}

function startAt(kind) {
  const sleeps = store.state.sleeps;
  const lastEnd = sleeps.reduce((m, s) => Math.max(m, s.end ?? 0), 0);
  openTimeDialog({
    title: kind === 'night' ? 'Bedtime started earlier' : 'Nap started earlier',
    hint: 'When did baby fall asleep?',
    kind,
    validate: (at) => (at < lastEnd ? `That overlaps the previous sleep, which ended at ${fmtClock(lastEnd)}.` : ''),
    onConfirm: (at, k) => {
      toast(store.startSleep(k, at) ? 'Sleep started' : "Couldn't start. A sleep is already in progress or starts at that time.");
    },
  });
}

function wakeAt() {
  const s = store.ongoing;
  if (!s) return;
  openTimeDialog({
    title: 'Woke up earlier',
    hint: 'When did baby wake up?',
    validate: (at) => (at <= s.start ? `That's before the sleep started at ${fmtClock(s.start)}.` : ''),
    onConfirm: (at) => {
      store.endSleep(at);
      toast('Sleep logged');
    },
  });
}

/* ------------------------------------------------------------------ */
/* Import / export                                                     */
/* ------------------------------------------------------------------ */

async function onCsvChosen(file) {
  let result;
  try {
    result = parseHuckleberryCSV(await file.text());
  } catch (err) {
    result = { ok: false, error: `Couldn't read that file (${err.message}).` };
  }
  if (!result.ok) return showMessage('Import failed', result.error);
  const { sleeps, stats } = result;
  if (!sleeps.length) {
    const types = Object.entries(stats.types).map(([t, n]) => `${t} (${n})`).join(', ');
    return showMessage(
      'No sleeps found',
      `Read ${num(stats.rows)} rows but none were readable sleep entries. Entry types in the file: ${types || 'none'}.`,
    );
  }
  const dupes = store.countDuplicates(sleeps);
  const fresh = sleeps.length - dupes;
  ui.preview = sleeps;
  const day = (ms) => new Date(ms).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' });
  const types = Object.entries(stats.types)
    .filter(([t]) => !/sleep|nap/i.test(t))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([t, n]) => `${esc(t)} ${num(n)}`)
    .join(' · ');
  showDialog(
    `<form>
      <h2>Import ${num(fresh)} ${fresh === 1 ? 'sleep' : 'sleeps'}?</h2>
      <p class="muted small">${day(stats.first)} to ${day(stats.last)}</p>
      <div class="stats">
        <div><b>${num(stats.naps)}</b><span class="muted small">naps</span></div>
        <div><b>${num(stats.nights)}</b><span class="muted small">night sleeps</span></div>
      </div>
      <p class="small muted" style="margin-top:10px">${
        dupes ? `${num(dupes)} already in the app will be skipped. ` : ''
      }${stats.skippedNonSleep ? `Ignored ${num(stats.skippedNonSleep)} other entries (${types}). ` : ''}${
        stats.skippedInvalid ? `${num(stats.skippedInvalid)} sleep rows couldn't be read${stats.invalid[0] ? ` (e.g. line ${stats.invalid[0].line}: ${esc(stats.invalid[0].reason)})` : ''}. ` : ''
      }${stats.noTypeColumn ? 'No "Type" column found, so every row was treated as sleep. ' : ''}Times are read in this device's time zone. Naps and night sleep are told apart by time of day; you can fix any entry afterwards.</p>
      <div class="dialog-actions">
        <button type="button" class="btn secondary" data-action="close">Cancel</button>
        <button class="btn" ${fresh ? '' : 'disabled'}>Import</button>
      </div>
    </form>`,
    () => {
      const { added } = store.mergeSleeps(ui.preview);
      ui.preview = null;
      closeDialog();
      ui.tab = 'today';
      render();
      toast(`Imported ${num(added)} ${added === 1 ? 'sleep' : 'sleeps'}`);
    },
  );
}

function showMessage(title, text) {
  showDialog(`<form><h2>${esc(title)}</h2><p class="muted" style="margin-top:6px">${esc(text)}</p>
    <div class="dialog-actions"><button type="button" class="btn" data-action="close">OK</button></div></form>`);
}

function exportBackup() {
  const blob = new Blob([store.exportJSON()], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `napberry-backup-${toInputValue(Date.now()).slice(0, 10)}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function onJsonChosen(file) {
  try {
    const { added, duplicates } = store.importJSON(await file.text());
    toast(`Backup merged: ${num(added)} added${duplicates ? `, ${num(duplicates)} already there` : ''}`);
  } catch (err) {
    showMessage('Import failed', err.message || 'That file could not be read.');
  }
}

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

let toastTimer;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

/** Read the Schedule card and save it. Gradual shifts keep their start unless the starting point changes. */
function saveSchedule() {
  const q = (name) => document.querySelector(`#schedule [data-s="${name}"]`);
  const { settings, sleeps } = store.state;
  const now = Date.now();
  const startOfToday = startOfDay(now);
  const minutesOf = (value, fallback) => {
    const m = parseHHMM(value);
    return m == null ? fallback : m;
  };

  const priority = document.querySelector('#schedule input[name="priority"]:checked')?.value ?? null;
  const bedtime = q('bed-time')?.value || null;
  const patch = { priority, bedtime };
  // Remember the bedtime she had before this change: if gradual shifting is turned on next, that is
  // the natural place to start from (better than a guess from the log).
  if (settings.bedtime && bedtime && settings.bedtime !== bedtime) ui.prevBedtime = parseHHMM(settings.bedtime);

  if (bedtime && q('bed-gradual')?.checked) {
    const prev = settings.bedShift;
    const typed = q('bed-from') ? minutesOf(q('bed-from').value, null) : null;
    // A "from" after midnight (like 00:15) means just past the end of the day.
    const typedFrom = typed != null && typed < 12 * 60 ? typed + 24 * 60 : typed;
    const fromMin = typedFrom ?? prev?.fromMin ?? ui.prevBedtime ?? recentBedtime(sleeps, now) ?? prediction(now).bedtimeMin;
    const moved = prev && typedFrom != null && typedFrom !== prev.fromMin;
    patch.bedShift = { pace: q('bed-pace')?.value ?? prev?.pace ?? DEFAULT_PACE, startedAt: prev && !moved ? prev.startedAt : startOfToday, fromMin };
  } else {
    patch.bedShift = null;
  }

  const wakeTime = q('wake-time')?.value || null;
  patch.wake = wakeTime ? { time: wakeTime, range: Number(q('wake-range')?.value) || settings.wake?.range || 30 } : null;
  if (wakeTime && q('wake-gradual')?.checked) {
    const prev = settings.wakeShift;
    const typed = q('wake-from') ? minutesOf(q('wake-from').value, null) : null;
    const fromMin = typed ?? prev?.fromMin ?? recentWake(sleeps, now) ?? parseHHMM(wakeTime);
    const moved = prev && typed != null && typed !== prev.fromMin;
    patch.wakeShift = { pace: q('wake-pace')?.value ?? prev?.pace ?? DEFAULT_PACE, startedAt: prev && !moved ? prev.startedAt : startOfToday, fromMin };
  } else {
    patch.wakeShift = null;
  }
  store.setSettings(patch);
}

const actions = {
  tab: (el) => {
    ui.tab = el.dataset.tab;
    render();
    window.scrollTo(0, 0);
    if (ui.tab === 'settings') alerts.refresh(); // the Supabase setup may have been finished since last time
  },
  start: (el) => {
    if (!store.startSleep(el.dataset.kind)) toast('A sleep is already in progress.');
  },
  'start-at': (el) => startAt(el.dataset.kind),
  wake: () => {
    store.endSleep();
    toast('Sleep logged');
  },
  'wake-at': wakeAt,
  edit: (el) => openSleepEditor(el.dataset.id),
  add: () => openSleepEditor(null),
  close: closeDialog,
  offset: (el) => {
    const input = $('dialog').querySelector('input[name="at"]');
    input.value = toInputValue(Date.now() - Number(el.dataset.minutes) * MIN);
    updateTimeAgo();
  },
  'more-history': () => {
    ui.historyDays += 14;
    renderMain();
  },
  'copy-sql': async () => {
    let sql;
    try {
      const res = await fetch('supabase/setup.sql', { cache: 'no-cache' });
      if (!res.ok) throw new Error(String(res.status));
      sql = await res.text();
    } catch {
      toast("Couldn't load the SQL. Check your connection and try again.");
      return;
    }
    if (await copyText(sql)) toast('Copied. Paste it into the Supabase SQL Editor and press Run.');
    else showTextDialog('Database update', 'Select all, copy, then paste into the Supabase SQL Editor and press Run.', sql);
  },
  settle: (el) => openSettle(el.dataset.id),
  'rough-day': openRoughDay,
  'rough-day-off': () => rough(null, 'Back to the usual plan'),
  'plan-start': () => {
    const d = DEFAULT_WINDOW_PLAN;
    if (!confirm(`Start the ${d.trialDays}-day wake window experiment? This also sets bedtime to ${fmtMinutesAsClock(parseHHMM(PLAN_BEDTIME))} and the morning wake to ${fmtMinutesAsClock(parseHHMM(PLAN_WAKE.time))}, and turns off any gradual shifting.`)) return;
    store.setSettings({
      windowPlan: { ...d, windows: [...d.windows], final: { ...d.final }, startedAt: Date.now() },
      bedtime: PLAN_BEDTIME,
      bedShift: null,
      wake: { ...PLAN_WAKE },
      wakeShift: null,
    });
    toast('The experiment has started. Napberry will review it after 3 days.');
  },
  'grow-apply': () => {
    const plan = store.state.settings.windowPlan;
    const step = growthNow();
    if (!plan || !step?.due) return;
    store.setSettings({ windowPlan: applyGrowth(plan, step) });
    toast(`Updated for ${fmtAge(step.age)}.`);
  },
  'grow-snooze': () => {
    const plan = store.state.settings.windowPlan;
    if (!plan) return;
    store.setSettings({ windowPlan: { ...plan, growSnooze: Date.now() + 7 * 24 * 60 * MIN } });
    toast("Okay, I'll ask again in a week.");
  },
  'plan-keep': () => {
    const cur = store.state.settings.windowPlan;
    if (!cur) return;
    store.setSettings({ windowPlan: { ...cur, permanent: true } });
    toast('These are now her wake windows. Change them any time in Settings.');
  },
  'plan-restart': () => {
    const cur = store.state.settings.windowPlan;
    if (!cur) return;
    const { permanent, ...rest } = cur; // a new trial: the windows are being tested again
    store.setSettings({ windowPlan: { ...rest, startedAt: Date.now() } });
    toast(`${permanent ? 'Testing' : 'Another'} ${cur.trialDays} days, starting now.`);
  },
  'plan-off': () => {
    if (!confirm('Turn off your wake window plan? Napberry goes back to learning her windows.')) return;
    store.setSettings({ windowPlan: null });
    toast('Back to learned wake windows');
  },
  'alerts-on': () => alerts.enable(),
  'alerts-off': () => alerts.disable(),
  'alerts-test': () => alerts.test(),
  'alerts-check': async () => {
    await alerts.refresh();
    if (alerts.state.phase === 'needs-db' || alerts.state.phase === 'needs-function') toast('Not ready yet. Give it a minute and check again.');
  },
  'copy-push-sql': () => copySetupFile('supabase/push.sql', 'Alerts SQL', 'Select all, copy, then paste it into the Supabase SQL Editor and press Run.'),
  'copy-push-fn': () => copySetupFile('supabase/functions/napberry-push/index.ts', 'Function code', 'Select all, copy, then paste it into the Edge Function editor in Supabase.'),
  'start-early': () => {
    const p = prediction();
    const planned = p.mode === 'awake' && p.next.kind === 'nap' ? p.next.at : undefined;
    const s = store.startSleep('nap', Date.now(), { early: true, planned });
    toast(s ? 'Noted that she fell asleep early. Napberry will learn from it.' : 'A sleep is already in progress.');
  },
  'clear-bed': () => {
    store.setSettings({ bedtime: null, bedShift: null });
    renderMain();
  },
  'clear-wake': () => {
    store.setSettings({ wake: null, wakeShift: null });
    renderMain();
  },
  'pick-csv': () => $('csv-input').click(),
  'pick-json': () => $('json-input').click(),
  'export-json': exportBackup,
  reset: () => {
    const extra = sync.enabled ? ' Sync turns off on this phone; the synced copy is not deleted.' : '';
    if (confirm(`Erase all sleep data and the baby profile from this phone? This cannot be undone.${extra}`)) {
      sync.leave();
      store.reset();
      ui.tab = 'today';
      toast('All data erased');
    }
  },
  'sync-now': async () => {
    toast('Syncing…');
    await sync.syncNow();
    toast(sync.status.state === 'ok' ? 'Up to date' : syncLabel());
  },
  'sync-off': () => {
    if (confirm('Turn off sync on this phone? Your data stays here, and you can rejoin later with the invite.')) {
      sync.leave();
      render();
      toast('Sync turned off');
    }
  },
  'copy-invite': async () => {
    if (await copyText(inviteLink())) toast('Invite copied');
    else showInviteDialog();
  },
  'share-invite': async () => {
    const url = inviteLink();
    if (navigator.share) {
      try {
        await navigator.share({ title: 'Napberry', text: `Join ${store.state.baby?.name ?? 'our baby'}'s sleep log on Napberry`, url });
      } catch {
        /* cancelled */
      }
    } else if (await copyText(url)) toast('Invite copied');
    else showInviteDialog();
  },
};

/** Fetch a file the Supabase setup needs from this site and put it on the clipboard (with a select-all fallback). */
async function copySetupFile(path, title, hint, adjust = (text) => text) {
  let text;
  try {
    const res = await fetch(path, { cache: 'no-cache' });
    if (!res.ok) throw new Error(String(res.status));
    text = adjust(await res.text());
  } catch {
    toast("Couldn't load it. Check your connection and try again.");
    return;
  }
  if (await copyText(text)) toast(`Copied. ${title === 'Function code' ? 'Paste it into the Edge Function editor.' : 'Paste it into the Supabase SQL Editor and press Run.'}`);
  else showTextDialog(title, hint, text);
}

const inviteLink = () => `${location.origin}${location.pathname}#join=${sync.invite()}`;

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function showTextDialog(title, hint, text) {
  showDialog(`<form><h2>${esc(title)}</h2><p class="muted small">${esc(hint)}</p>
    <label class="field"><textarea readonly rows="10" onfocus="this.select()">${esc(text)}</textarea></label>
    <div class="dialog-actions"><button type="button" class="btn" data-action="close">Done</button></div></form>`);
}

function showInviteDialog() {
  showDialog(`<form><h2>Invite link</h2><p class="muted small">Copy this and send it to the other phone.</p>
    <label class="field"><textarea readonly rows="4" onfocus="this.select()">${esc(inviteLink())}</textarea></label>
    <div class="dialog-actions"><button type="button" class="btn" data-action="close">Done</button></div></form>`);
}

const errorText = (err) => (err && err.message) || 'Something went wrong. Try again.';

function formError(form, msg) {
  const el = form.querySelector('.error');
  if (!el) return;
  el.textContent = msg;
  el.hidden = !msg;
}

async function joinWith(text) {
  ui.joinText = text;
  ui.joining = { state: 'working' };
  renderMain();
  try {
    await sync.join(text);
    ui.joining = null;
    ui.joinText = '';
    render();
    toast(store.state.baby ? 'Joined. Everything is here.' : 'Joined. Set up the baby below.');
  } catch (err) {
    // On the welcome screen the error shows under the form; otherwise there is no form to show it in.
    ui.joining = store.state.baby ? null : { error: errorText(err) };
    render();
    if (store.state.baby) toast(errorText(err));
  }
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (el) actions[el.dataset.action]?.(el);
});

document.addEventListener('submit', async (e) => {
  const form = e.target;
  if (form.id === 'onboard') {
    e.preventDefault();
    const data = new FormData(form);
    const birth = parseDateOnly(data.get('birth'));
    if (birth == null) return;
    store.setBaby({ name: String(data.get('name')).trim(), birth });
  } else if (form.id === 'join') {
    e.preventDefault();
    joinWith(String(new FormData(form).get('invite')));
  } else if (form.id === 'sync-setup') {
    e.preventDefault();
    const data = new FormData(form);
    const btn = form.querySelector('button');
    btn.disabled = true;
    btn.textContent = 'Checking…';
    formError(form, '');
    try {
      await sync.enable({ url: String(data.get('url')), key: String(data.get('key')) });
      render();
      toast('Sync is on. Share the invite with the other phone.');
    } catch (err) {
      formError(form, errorText(err));
      btn.disabled = false;
      btn.textContent = 'Turn on sync';
    }
  }
});

document.addEventListener('input', (e) => {
  if (e.target.matches?.('#dialog input[name="at"]')) updateTimeAgo();
});

document.addEventListener('change', (e) => {
  const t = e.target;
  const quiet = (fn) => {
    ui.quiet = true;
    try {
      fn();
    } finally {
      ui.quiet = false;
    }
  };
  if (t.matches('[data-setting="name"]')) {
    quiet(() => store.setBaby({ ...store.state.baby, name: t.value.trim() }));
  } else if (t.matches('[data-setting="birth"]')) {
    const birth = parseDateOnly(t.value);
    if (birth != null) quiet(() => store.setBaby({ ...store.state.baby, birth }));
  } else if (t.closest('#schedule')) {
    quiet(saveSchedule);
    renderMain();
  } else if (t.closest('#windowplan')) {
    quiet(savePlan);
    renderMain();
  } else if (t.id === 'csv-input' && t.files[0]) {
    onCsvChosen(t.files[0]);
    t.value = '';
  } else if (t.id === 'json-input' && t.files[0]) {
    onJsonChosen(t.files[0]);
    t.value = '';
  }
});

document.addEventListener('toggle', (e) => {
  if (e.target.id === 'why') ui.whyOpen = e.target.open;
}, true);

const editingInMain = () => {
  const a = document.activeElement;
  return Boolean(a && $('main').contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName));
};

store.subscribe((_state, meta) => {
  if (ui.quiet) return renderHeader();
  // Don't wipe a field someone is typing in just because the other phone synced something.
  if (meta?.remote && editingInMain()) {
    ui.dirty = true;
    return renderHeader();
  }
  render();
});

document.addEventListener('focusout', () => {
  if (!ui.dirty) return;
  setTimeout(() => {
    if (!editingInMain()) {
      ui.dirty = false;
      renderMain();
    }
  }, 0);
});

alerts.onChange(() => {
  if (ui.tab === 'settings' && store.state.baby && !editingInMain()) renderMain();
});

let lastDbOutdated = false;
sync.onChange(() => {
  renderHeader();
  renderTabs();
  const el = $('sync-status');
  if (el) el.textContent = syncLabel();
  // The update was just done (or just found to be needed): show or clear the notice.
  if (sync.dbOutdated !== lastDbOutdated) {
    lastDbOutdated = sync.dbOutdated;
    if (ui.tab === 'settings' && store.state.baby && !editingInMain()) renderMain();
  }
});

function tick() {
  if (document.hidden) return;
  const el = $('sync-status');
  if (el) el.textContent = syncLabel();
  if (!store.state.baby || ui.tab !== 'today' || $('dialog').open) return;
  renderMain();
}
setInterval(tick, 15_000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    renderHeader();
    autoGrow();
    tick();
  }
});

// Opened from an invite link? Join before showing the welcome screen.
const linked = /#join=(nb1\.[A-Za-z0-9_-]+)/.exec(location.hash);
if (linked) history.replaceState(null, '', location.pathname + location.search);
const linkedInvite = linked && parseInvite(linked[1]) ? linked[1] : null;
const alreadyThere = linkedInvite && sync.enabled && sync.invite() === linkedInvite;
const joinNow = linkedInvite && !alreadyThere && (!sync.enabled || confirm('This phone already syncs with a different Napberry. Switch to the one in this invite? Sleeps on this phone are added to it.'));

if (joinNow) ui.joining = { state: 'working' };
render();
if (joinNow) joinWith(linkedInvite);
else {
  sync.start();
  if (alreadyThere) toast('Already joined');
  else if (linked) {
    ui.joinText = linked[1];
    ui.joining = { error: "That invite link looks incomplete. Ask for it to be sent again." };
    render();
  }
}

alerts.start();
autoGrow();

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
