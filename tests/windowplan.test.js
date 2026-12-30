import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planByWindows, evaluateWindowPlan, windowAfter, DEFAULT_WINDOW_PLAN, BRIDGE_LEN } from '../src/windowplan.js';
import { predict } from '../src/predict.js';
import { planAlert } from '../src/alerts.js';
import { cleanSettings, cleanSettingsPatch, cleanFlags } from '../src/settings.js';
import { createStore } from '../src/store.js';
import { MIN, HOUR, DAY } from '../src/time.js';
import { at } from './helpers.js';

const D = (h, m = 0) => at(2026, 12, 3, h, m);
const BED = D(20);
const clock = (ms) => new Date(ms).toTimeString().slice(0, 5);
const PLAN = { ...DEFAULT_WINDOW_PLAN, flex: 0, startedAt: D(0) }; // windows followed exactly
const PROTECT_PLAN = { ...DEFAULT_WINDOW_PLAN, startedAt: D(0) }; // later windows may bend to hold bedtime
const plan = (args) => planByWindows({ plan: PLAN, bed: BED, napLength: () => 45, ...args });
const naps = (p) => p.items.filter((i) => i.kind === 'nap');
const bedOf = (p) => p.items.at(-1);
const times = (p) => naps(p).map((n) => clock(n.at));

test('the plan is the one asked for: 90, 95, 100, 105, 105 then a final 105 to 120', () => {
  assert.deepEqual(DEFAULT_WINDOW_PLAN.windows, [90, 95, 100, 105, 105]);
  assert.deepEqual(DEFAULT_WINDOW_PLAN.final, { min: 105, max: 120 });
  assert.equal(DEFAULT_WINDOW_PLAN.lead, 10, 'the routine starts 10 minutes before');
  assert.equal(DEFAULT_WINDOW_PLAN.trialDays, 3);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 9].map((k) => windowAfter(DEFAULT_WINDOW_PLAN, k)), [90, 95, 100, 105, 105, 105, 105, 105], 'after the fifth it stays at the last one');
});

test('from a 7:30 wake with hour-long naps: four naps on the plan windows, bedtime on the 8:00 target', () => {
  const p = plan({ t0: D(7, 30), napLength: () => 60 });
  assert.deepEqual(times(p), ['09:00', '11:35', '14:15', '17:00'], '7:30 + 90, then + 95, + 100, + 105 after each nap');
  assert.deepEqual(naps(p).map((n) => n.window), [90, 95, 100, 105]);
  assert.equal(naps(p).length, 4);
  assert.equal(clock(bedOf(p).at), '20:00');
  assert.ok(bedOf(p).window >= 105 && bedOf(p).window <= 120, 'a final window of 105 to 120 minutes');
  assert.ok(naps(p).every((n) => !n.bridge));
});

test('short naps make it five; a sixth is not the default', () => {
  const short = plan({ t0: D(7, 30), napLength: () => 30 });
  assert.equal(naps(short).length, 5, 'five when naps run short');
  assert.equal(clock(bedOf(short).at), '20:00');
  for (const len of [15, 20, 25, 30, 35, 40]) {
    assert.ok(naps(plan({ t0: D(7, 30), napLength: () => len })).length <= 5, `${len}-minute naps never need a sixth from the morning`);
  }
  for (const len of [50, 60, 75]) {
    assert.equal(naps(plan({ t0: D(7, 30), napLength: () => len })).length, 4, `${len}-minute naps: four`);
  }
});

test('a sixth nap appears only when five are already done and the day is still young', () => {
  const p = plan({ t0: D(15, 30), napsDone: 5, napLength: () => 30, prevKind: 'nap', prevLen: 30 });
  assert.equal(naps(p).length, 1);
  assert.equal(naps(p)[0].number, 6);
  assert.equal(clock(naps(p)[0].at), '17:15', 'window 6 stays at the last value, 105');
  assert.ok(Math.abs(bedOf(p).offset) <= 20, 'and bedtime lands near the target');
  // Five naps done and it is already late in the day: no sixth, bedtime comes early.
  const late = plan({ t0: D(17, 45), napsDone: 5, napLength: () => 30, prevKind: 'nap', prevLen: 30 });
  assert.equal(naps(late).length, 0);
});

test('an earlier bedtime is preferred to a late bridge nap', () => {
  const p = plan({ t0: D(7, 30), napLength: () => 45 });
  assert.equal(naps(p).length, 4);
  assert.ok(naps(p).every((n) => !n.bridge), 'no bridge nap');
  assert.equal(clock(bedOf(p).at), '19:00');
  assert.equal(Math.round(bedOf(p).offset), -60);
  // Four naps are done and she woke at 5:30: no late nap, bedtime comes early instead.
  const late = plan({ t0: D(17, 30), napsDone: 4, napLength: () => 40, prevKind: 'nap', prevLen: 40 });
  assert.equal(naps(late).length, 0);
  assert.ok(bedOf(late).offset < 0 && clock(bedOf(late).at) === '19:30');
});

test('a bridge nap, when there is one, is 15 to 25 minutes', () => {
  assert.ok(BRIDGE_LEN >= 15 && BRIDGE_LEN <= 25);
  let seen = 0;
  for (const len of [30, 35, 40, 45, 50, 60, 75, 90]) {
    for (const t0 of [D(7, 30), D(8, 15), D(9, 35), D(14), D(16, 30)]) {
      const p = plan({ t0, napsDone: t0 < D(10) ? (t0 < D(8, 30) ? 0 : 1) : t0 < D(15) ? 3 : 4, napLength: () => len, prevKind: 'nap', prevLen: len });
      for (const n of naps(p).filter((x) => x.bridge)) {
        seen++;
        assert.ok(n.len >= 15 && n.len <= 25, `${len}m naps from ${clock(t0)}: bridge of ${n.len}`);
        assert.equal(n, naps(p).at(-1), 'only the last nap can be a bridge nap');
      }
    }
  }
  assert.ok(seen > 0, 'the cases above do include bridge naps');
});

test('the schedule is recalculated from each actual nap, using the window for that point in the day', () => {
  // Nap 1 ended at 9:50 (a long one): the next window is window 2 (95) from the real wake time.
  const afterOne = plan({ t0: D(9, 50), napsDone: 1, napLength: () => 45, prevKind: 'nap', prevLen: 80 });
  assert.equal(clock(naps(afterOne)[0].at), '11:25');
  assert.equal(naps(afterOne)[0].number, 2);
  // Nap 3 ended at 2:20: window 4 (105).
  const afterThree = plan({ t0: D(14, 20), napsDone: 3, napLength: () => 45, prevKind: 'nap', prevLen: 45 });
  assert.equal(clock(naps(afterThree)[0].at), '16:05');
  // After nap 4: window 5 (105).
  const afterFour = plan({ t0: D(15, 40), napsDone: 4, napLength: () => 30, prevKind: 'nap', prevLen: 30 });
  assert.equal(clock(naps(afterFour)[0].at), '17:25');
  assert.equal(naps(afterFour)[0].number, 5);
});

test('a short nap does not shorten the next window on its own; one she woke fussy from shortens it a little', () => {
  const base = plan({ t0: D(9, 30), napsDone: 1, prevKind: 'nap', prevLen: 40 });
  const shortHappy = plan({ t0: D(9, 30), napsDone: 1, prevKind: 'nap', prevLen: 15, prevMood: 'happy' });
  const shortUnknown = plan({ t0: D(9, 30), napsDone: 1, prevKind: 'nap', prevLen: 15 });
  const shortFussy = plan({ t0: D(9, 30), napsDone: 1, prevKind: 'nap', prevLen: 15, prevMood: 'fussy' });
  const first = (p) => naps(p)[0].window;
  assert.equal(first(shortHappy), 95);
  assert.equal(first(shortUnknown), 95);
  assert.equal(first(base), 95);
  assert.equal(first(shortFussy), 85, 'only 10 minutes, and only after a fussy wake');
  const longFussy = plan({ t0: D(9, 30), napsDone: 1, prevKind: 'nap', prevLen: 50, prevMood: 'fussy' });
  assert.equal(first(longFussy), 95, 'a long nap she woke fussy from is not shortened either');
});

test('the routine starts 10 minutes before every predicted sleep, naps and bedtime', () => {
  const p = plan({ t0: D(7, 30), napLength: () => 60 });
  for (const item of p.items) assert.equal((item.at - item.routineAt) / MIN, 10);
  const wider = planByWindows({ plan: { ...PLAN, lead: 15 }, bed: BED, t0: D(7, 30), napLength: () => 60 });
  for (const item of wider.items) assert.equal((item.at - item.routineAt) / MIN, 15);
});

test('nothing here shortens a nap or limits sleep: long naps just push the day later and bedtime follows', () => {
  const p = plan({ t0: D(7, 30), napLength: () => 100 });
  assert.ok(naps(p).filter((n) => !n.bridge).every((n) => n.len === 100));
  assert.ok(naps(p).length >= 3);
});

/* ------------------------------------------------------------------ */
/* Through predict()                                                   */
/* ------------------------------------------------------------------ */

const BABY = { name: 'Scottie', birth: at(2026, 8, 1) }; // 4 months
const nap = (start, end, flags) => ({ id: `${start}`, start, end, kind: 'nap', notes: '', ...(flags ? { flags } : {}) });
const night = { id: 'n', start: D(7, 30) - 11 * HOUR, end: D(7, 30), kind: 'night', notes: '' };
const SETTINGS = { bedtime: '20:00', wake: { time: '07:30', range: 30 }, windowPlan: PLAN };
const run = (sleeps, now, settings = SETTINGS) => predict({ sleeps: [night, ...sleeps], baby: BABY, settings, now });

test('predict plans from the family windows: first nap 90 minutes after the 7:30 wake, routine 10 minutes before', () => {
  const p = run([], D(7, 40));
  assert.equal(p.mode, 'awake');
  assert.equal(clock(p.next.at), '09:00');
  assert.equal(clock(p.next.routineAt), '08:50');
  assert.equal(p.next.earliest, p.next.routineAt, 'the alert and the sweet spot start at the routine');
  assert.equal(p.windowPlan.lead, 10);
  assert.ok(p.reasons[0].includes("Your plan's wake window 1 is 1h 30m"), p.reasons[0]);
  assert.ok(p.reasons.some((r) => /experiment/.test(r)));
  assert.equal(p.next.number, 1);
});

test('predict recalculates after the actual nap and says a short nap did not shorten the window', () => {
  const p = run([nap(D(9), D(9, 15))], D(9, 20));
  assert.equal(clock(p.next.at), '10:50', 'wake window 2 is 95 minutes from the actual 9:15 wake');
  assert.ok(p.reasons.some((r) => /short \(15m\), but nothing says she woke upset/.test(r)), p.reasons.join('\n'));
  const happy = run([nap(D(9), D(9, 15), { mood: 'happy' })], D(9, 20));
  assert.ok(happy.reasons.some((r) => /she woke happy/.test(r)));
  assert.equal(clock(happy.next.at), '10:50');
  const fussy = run([nap(D(9), D(9, 15), { mood: 'fussy' })], D(9, 20));
  assert.equal(clock(fussy.next.at), '10:40');
  assert.ok(fussy.reasons[0].includes('shortened by 10m because the last nap was short and she woke fussy'));
});

test('asleep: the nap is never cut short and nobody is asked to wake her', () => {
  const asleep = [nap(D(9), D(9, 40)), { id: 'o', start: D(17, 30), end: null, kind: 'nap', notes: '' }];
  for (const now of [D(17, 50), D(19, 0), D(20, 30)]) {
    const p = run(asleep, now);
    assert.equal(p.mode, 'asleep');
    assert.equal(p.wakeBy, null);
    assert.ok(!p.notes.some((n) => /wake her by|Wake by/i.test(n)), p.notes.join(' / '));
    assert.ok(p.expectedWake >= now, 'planned from when she wakes');
    assert.ok(p.after.length >= 1 && p.after.at(-1).kind === 'bedtime');
  }
  assert.ok(run(asleep, D(19, 0)).notes.some((n) => /sleeping past the usual.*nothing is cut short/.test(n)));
});

test('without a window plan nothing changes: the learned planner is used', () => {
  const off = run([nap(D(9), D(9, 40))], D(9, 45), { bedtime: '20:00' });
  assert.equal(off.windowPlan, null);
  assert.ok(off.next.routineAt === undefined);
  assert.ok(!off.reasons.some((r) => /Your plan's wake window/.test(r)));
});

test('the alert is for starting the routine, a little before sleep', () => {
  const p = run([nap(D(9), D(9, 35))], D(9, 40));
  const alert = planAlert({ prediction: p, baby: BABY, now: D(9, 40) });
  assert.equal(alert.action, 'set');
  assert.equal(alert.fireAt, Math.round(p.next.routineAt / MIN) * MIN);
  assert.equal(alert.title, "Time to start Scottie's nap routine");
  assert.equal(alert.body, 'Nap 2: start the routine now, and expect sleep around 11:10 AM. Scottie woke at 9:35 AM.');
});

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

test('the plan is validated: odd values turn it off rather than being guessed at', () => {
  assert.equal(cleanSettings({ bedtime: '20:00' }).windowPlan, null, 'off for settings from before it existed');
  const good = cleanSettingsPatch({ windowPlan: { windows: [90, 95, 100, 105, 105], final: { min: 105, max: 120 }, startedAt: D(8) } }).windowPlan;
  assert.deepEqual(good, { windows: [90, 95, 100, 105, 105], final: { min: 105, max: 120 }, lead: 10, earlier: 60, flex: 15, napMin: 180, napMax: 240, grow: 'suggest', trialDays: 3, startedAt: D(8) });
  const bad = [
    { windows: [90, 95], final: { min: 105, max: 120 } },
    { windows: [90, 95, 100, 105, 105, 105, 105], final: { min: 105, max: 120 } },
    { windows: [90, 'x', 100], final: { min: 105, max: 120 } },
    { windows: [10, 95, 100], final: { min: 105, max: 120 } },
    { windows: [90, 95, 100], final: { min: 120, max: 105 } },
    { windows: [90, 95, 100], final: {} },
    { windows: [90, 95, 100], final: { min: 105, max: 120 }, lead: 90 },
    { windows: [90, 95, 100], final: { min: 105, max: 120 }, flex: 60 },
    'plan',
    null,
  ];
  for (const raw of bad) assert.equal(cleanSettingsPatch({ windowPlan: raw }).windowPlan, null, JSON.stringify(raw));
  assert.deepEqual(cleanFlags({ mood: 'happy', settle: 1 }), { settle: 1, mood: 'happy' });
  assert.equal(cleanFlags({ mood: 'angry' }), undefined);
});

const memoryStorage = () => {
  const data = new Map();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, String(v)), removeItem: (k) => data.delete(k) };
};

test('the plan and the mood notes are saved and synced like the other settings', () => {
  const t = { now: D(8) };
  const store = createStore(memoryStorage(), { clock: () => t.now });
  store.setBaby({ name: 'Scottie', birth: BABY.birth });
  store.setSettings({ windowPlan: PLAN, bedtime: '20:00', wake: { time: '07:30', range: 30 } });
  assert.deepEqual(store.state.settings.windowPlan, PLAN);
  assert.deepEqual(store.pendingSnapshot().profile.settings.windowPlan, PLAN);
  const s = store.startSleep('nap', D(9));
  t.now = D(9, 30);
  store.endSleep(t.now);
  store.updateSleep(s.id, { flags: { mood: 'fussy', settle: 2 } });
  assert.deepEqual(store.pendingSnapshot().sleeps.find((x) => x.id === s.id).flags, { settle: 2, mood: 'fussy' });
  store.ackPending(store.pendingSnapshot());
  const stamp = store.state.profileAt;
  store.applyRemote({ profile: { baby: { name: 'Scottie', birth: BABY.birth }, settings: { bedtime: '20:00' }, updatedAt: stamp + 5 } });
  assert.deepEqual(store.state.settings.windowPlan, PLAN, 'a phone that does not know about it leaves it alone');
  store.applyRemote({ profile: { baby: { name: 'Scottie', birth: BABY.birth }, settings: { windowPlan: null }, updatedAt: stamp + 9 } });
  assert.equal(store.state.settings.windowPlan, null, 'turning it off on one phone turns it off on the other');
});

/* ------------------------------------------------------------------ */
/* The trial                                                           */
/* ------------------------------------------------------------------ */

function trialNaps(startedAt, rows) {
  // rows: [dayOffset, startHour, lengthMinutes, flags]
  const out = [];
  let prevEnd = null;
  rows.forEach(([day, hour, len, flags], i) => {
    const start = startedAt + day * DAY + hour * HOUR;
    out.push({ id: `t${i}`, start, end: start + len * MIN, kind: 'nap', notes: '', ...(flags ? { flags } : {}) });
    prevEnd = start + len * MIN;
  });
  return out;
}
const DAYROWS = (len, flags) => [0, 1, 2].flatMap((d) => [[d, 9, len, flags], [d, 11.5, len, flags], [d, 14, len, flags], [d, 16.5, len, flags]]);

test('during the trial it says which day it is and holds back advice', () => {
  const sleeps = trialNaps(D(0), DAYROWS(40).slice(0, 4));
  const day1 = evaluateWindowPlan({ sleeps, plan: PLAN, now: D(18) });
  assert.equal(day1.day, 1);
  assert.equal(day1.finished, false);
  assert.deepEqual(day1.advice, [], 'no recommendations until the 3 days are over');
  assert.equal(evaluateWindowPlan({ sleeps, plan: PLAN, now: D(0) + 26 * HOUR }).day, 2);
  assert.equal(evaluateWindowPlan({ sleeps, plan: PLAN, now: D(0) + 50 * HOUR }).day, 3);
  assert.equal(day1.stats.naps, 4);
});

test('after 3 days: hard settling with short naps and fussy wakes suggests slightly shorter windows', () => {
  const sleeps = trialNaps(D(0), DAYROWS(28, { settle: 2, mood: 'fussy' }));
  const r = evaluateWindowPlan({ sleeps, plan: PLAN, now: D(0) + 3 * DAY + HOUR });
  assert.equal(r.finished, true);
  assert.equal(r.stats.naps, 12);
  assert.equal(Math.round(r.stats.avgLen), 28);
  assert.equal(r.stats.settle.failed, 12);
  assert.match(r.advice[0], /overtired.*5 minutes shorter/);
});

test('after 3 days: hard settling with good naps and happy wakes suggests slightly longer windows', () => {
  const sleeps = trialNaps(D(0), DAYROWS(55, { settle: 1, mood: 'happy' }));
  const r = evaluateWindowPlan({ sleeps, plan: PLAN, now: D(0) + 3 * DAY + HOUR });
  assert.match(r.advice[0], /not be tired enough.*5 minutes longer/);
});

test('after 3 days: easy settling and good naps means keep the windows', () => {
  const sleeps = trialNaps(D(0), DAYROWS(50, { mood: 'happy' }));
  const r = evaluateWindowPlan({ sleeps, plan: PLAN, now: D(0) + 3 * DAY + HOUR });
  assert.match(r.advice[0], /working, so keep them/);
  assert.equal(r.stats.mood.happy, 12);
});

test('after 3 days: too little data, or no mood notes, means no recommendation to change anything', () => {
  const few = evaluateWindowPlan({ sleeps: trialNaps(D(0), DAYROWS(40).slice(0, 4)), plan: PLAN, now: D(0) + 3 * DAY + HOUR });
  assert.match(few.advice[0], /Fewer than 6 naps/);
  const noMood = evaluateWindowPlan({ sleeps: trialNaps(D(0), DAYROWS(40, { settle: 2 })), plan: PLAN, now: D(0) + 3 * DAY + HOUR });
  assert.match(noMood.advice[0], /have a note on how she woke/);
  assert.ok(!/shorter|longer/.test(noMood.advice[0]), 'it does not suggest a change without mood data');
});

test('only naps inside the trial count, and the actual windows are compared with the plan', () => {
  const before = trialNaps(D(0) - 2 * DAY, [[0, 9, 40], [0, 11, 40]]);
  const inside = trialNaps(D(0), DAYROWS(45, { mood: 'happy' }));
  const r = evaluateWindowPlan({ sleeps: [...before, ...inside], plan: PLAN, now: D(0) + 3 * DAY + HOUR });
  assert.equal(r.stats.naps, 12);
  assert.ok(r.stats.avgWindow != null);
  // Windows here are about 105 minutes against a plan averaging 99, so it is close enough to say nothing about it.
  assert.equal(r.advice.length, 1);
  const drifted = evaluateWindowPlan({ sleeps: trialNaps(D(0), [0, 1, 2].flatMap((d) => [[d, 9, 45, { mood: 'happy' }], [d, 13, 45, { mood: 'happy' }], [d, 17, 45, { mood: 'happy' }]])), plan: PLAN, now: D(0) + 3 * DAY + HOUR });
  assert.ok(drifted.advice.some((a) => /not followed closely/.test(a)));
});

/* ------------------------------------------------------------------ */
/* Keeping the windows for good                                        */
/* ------------------------------------------------------------------ */

test('keeping the windows for good is a setting that is validated, saved and synced', () => {
  const kept = cleanSettingsPatch({ windowPlan: { ...PLAN, permanent: true } }).windowPlan;
  assert.equal(kept.permanent, true);
  for (const junk of [false, 'yes', 1, null]) {
    assert.ok(!('permanent' in cleanSettingsPatch({ windowPlan: { ...PLAN, permanent: junk } }).windowPlan), `${junk} does not count`);
  }
  assert.ok(!('permanent' in cleanSettings({ windowPlan: PLAN }).windowPlan), 'plans saved before it existed are still on trial');

  const t = { now: D(8) };
  const store = createStore(memoryStorage(), { clock: () => t.now });
  store.setBaby({ name: 'Scottie', birth: BABY.birth });
  store.setSettings({ windowPlan: PLAN });
  store.setSettings({ windowPlan: { ...store.state.settings.windowPlan, permanent: true } });
  assert.equal(store.pendingSnapshot().profile.settings.windowPlan.permanent, true);
  // Editing a number afterwards keeps it permanent.
  store.setSettings({ windowPlan: { ...store.state.settings.windowPlan, windows: [95, 100, 105, 110, 110] } });
  assert.equal(store.state.settings.windowPlan.permanent, true);
  assert.deepEqual(store.state.settings.windowPlan.windows, [95, 100, 105, 110, 110]);
});

test('once kept, the explanation stops calling them an experiment; the plan itself is unchanged', () => {
  const trial = run([nap(D(9), D(9, 40))], D(9, 45));
  const kept = run([nap(D(9), D(9, 40))], D(9, 45), { ...SETTINGS, windowPlan: { ...PLAN, permanent: true } });
  assert.ok(trial.reasons.at(-1).includes('an experiment'));
  assert.ok(kept.reasons.at(-1).startsWith('These are your wake windows.'));
  assert.ok(!kept.reasons.some((r) => /experiment/.test(r)));
  assert.equal(kept.windowPlan.permanent, true);
  assert.equal(trial.windowPlan.permanent, false);
  assert.deepEqual(kept.next, trial.next, 'same times either way');
  assert.deepEqual(kept.later, trial.later);
});

/* ------------------------------------------------------------------ */
/* Protecting bedtime: later windows bend a little to hold it          */
/* ------------------------------------------------------------------ */

const B730 = D(19, 30);
const hold = (len, over = {}) => planByWindows({ plan: { ...PROTECT_PLAN, ...over }, bed: B730, t0: D(7, 30), napLength: () => len });

test('with a 7:30 target, bedtime stays near 7:30 whatever length her naps were', () => {
  for (let len = 25; len <= 80; len += 5) {
    const p = hold(len);
    assert.ok(Math.abs(bedOf(p).offset) <= 20, `${len}-minute naps: bedtime ${clock(bedOf(p).at)} (${Math.round(bedOf(p).offset)} min off)`);
    assert.ok(bedOf(p).at >= D(19, 0) && bedOf(p).at <= D(20, 0), `${len}-minute naps stay between 7 and 8`);
  }
  // Without bending, the same days drift from before 6:30 to past 8.
  const drift = [25, 30, 35, 40, 45, 80].map((len) => bedOf(plan({ t0: D(7, 30), bed: B730, napLength: () => len })).at);
  assert.ok(Math.min(...drift) < D(19, 0) && Math.max(...drift) > D(19, 50), drift.map(clock).join(' '));
});

test('only the later windows bend, never the one she is in, never by more than the limit', () => {
  for (const len of [30, 40, 45, 70, 80]) {
    const p = hold(len);
    const n = naps(p);
    assert.equal(n[0].window, n[0].natural, `${len}m: the first window is the plan's`);
    for (const nap of n) assert.ok(Math.abs(nap.window - nap.natural) <= 15, `${len}m: window ${nap.number} bent ${nap.window - nap.natural}`);
  }
  const tight = hold(45, { flex: 5 });
  for (const nap of naps(tight)) assert.ok(Math.abs(nap.window - nap.natural) <= 5);
  // After nap 1 it is the same: the window she is in is the plan's, the rest may bend.
  const after = planByWindows({ plan: PROTECT_PLAN, bed: B730, t0: D(9, 40), napsDone: 1, napDone: 40, napLength: () => 45, prevKind: 'nap', prevLen: 40 });
  assert.equal(naps(after)[0].window, 95);
  assert.ok(Math.abs(bedOf(after).offset) <= 20);
});

test('windows are only bent as far as needed: a day that already lands on time follows the plan exactly', () => {
  const p = hold(55);
  assert.deepEqual(naps(p).map((n) => n.window), [90, 95, 100, 105]);
  assert.ok(Math.abs(bedOf(p).offset) <= 15);
});

test('with the limit at 0 the windows are followed exactly', () => {
  const p = hold(45, { flex: 0 });
  assert.deepEqual(naps(p).map((n) => n.window), [90, 95, 100, 105]);
  assert.ok(bedOf(p).offset < -15, 'and bedtime is allowed to drift early, as before');
});

test('stretching a window costs more than shrinking one, so a short-nap day gets five naps rather than very long windows', () => {
  const p = hold(35);
  assert.equal(naps(p).length, 5);
  assert.ok(naps(p).every((n) => n.window <= n.natural), 'no window stretched');
  assert.ok(Math.abs(bedOf(p).offset) <= 20);
});

test('predict: bedtime is held by default, explained, and left alone when another priority is chosen', () => {
  const settings = { bedtime: '19:30', wake: { time: '07:30', range: 30 }, windowPlan: PROTECT_PLAN };
  const wake = D(7, 30);
  const sleeps = [{ id: 'n', start: wake - 11 * HOUR, end: wake, kind: 'night', notes: '' }];
  const p = predict({ sleeps, baby: BABY, settings, now: wake + 10 * MIN });
  const bedIn = (pp) => [pp.next, ...pp.later].at(-1);
  assert.equal(bedIn(p).kind, 'bedtime');
  assert.ok(Math.abs(bedIn(p).offset) <= 20, `${clock(bedIn(p).at)}`);
  // The same day under another priority follows the windows exactly.
  const cues = predict({ sleeps, baby: BABY, settings: { ...settings, priority: 'cues' }, now: wake + 10 * MIN });
  assert.deepEqual([cues.next, ...cues.later].filter((i) => i.kind === 'nap').map((n) => n.window), [90, 95, 100, 105, 105].slice(0, [cues.next, ...cues.later].filter((i) => i.kind === 'nap').length));
  assert.ok(!cues.reasons.some((r) => /bent a little/.test(r)));
  // With her real nap lengths unknown the prior decides; find a day that needs bending and check the explanation.
  const wins = (pp) => [pp.next, ...pp.later].filter((i) => i.kind === 'nap').map((n) => Math.round(n.window));
  const bent = wins(p).some((w, i) => w !== [90, 95, 100, 105, 105][i]);
  assert.equal(p.reasons.some((r) => /bent a little from your plan/.test(r)), bent);
  assert.ok(p.reasons.some((r) => /close to your 7:30 PM target|Bedtime lands/.test(r)));
});

/* ------------------------------------------------------------------ */
/* Never later than the latest bedtime                                 */
/* ------------------------------------------------------------------ */

const lateWake = (wakeAt, over = {}, extra = {}) =>
  planByWindows({ plan: { ...PROTECT_PLAN, ...over }, bed: B730, t0: wakeAt, napsDone: 4, napLength: () => 45, prevKind: 'nap', prevLen: 45, ...extra });

test('waking late from a nap does not push bedtime past 8: the last stretch awake gets shorter instead', () => {
  const at630 = lateWake(D(18, 30));
  assert.equal(clock(bedOf(at630).at), '20:00');
  assert.equal(Math.round(bedOf(at630).window), 90, 'the final window is 90 minutes, not 105');
  assert.equal(naps(at630).length, 0);
  assert.equal(Math.round(bedOf(lateWake(D(18, 45))).window), 75);
  assert.equal(clock(bedOf(lateWake(D(18, 45))).at), '20:00');
  assert.equal(Math.round(bedOf(lateWake(D(19, 0))).window), 60);
  assert.equal(clock(bedOf(lateWake(D(19, 0))).at), '20:00');
  // Waking after 7 PM there is nothing left to give: at least an hour awake.
  assert.equal(clock(bedOf(lateWake(D(19, 15))).at), '20:15');
  // The way it was: fixed windows put bedtime at 8:15 for a 6:30 wake.
  assert.equal(clock(bedOf(lateWake(D(18, 30), { flex: 0 })).at), '20:15');
});

test('no wake-up before 6:45 PM, after any number of naps, makes bedtime later than 8 with a 7:30 target', () => {
  const bad = [];
  for (const k of [0, 1, 2, 3, 4, 5]) {
    for (let t = 8 * 60; t <= 18 * 60 + 45; t += 15) {
      for (const len of [30, 35, 45, 60, 75]) {
        const p = planByWindows({ plan: PROTECT_PLAN, bed: B730, t0: D(0) + t * MIN, napsDone: k, napLength: () => len, prevKind: k ? 'nap' : 'night', prevLen: len });
        if (bedOf(p).at > D(20, 1)) bad.push(`k=${k} wake ${clock(D(0) + t * MIN)} naps ${len}: ${clock(bedOf(p).at)}`);
      }
    }
  }
  assert.deepEqual(bad, []);
});

test('the family can set their own earliest and latest bedtime, and the target moves nothing past them', () => {
  // A target of 8:00 would allow 8:30 by default; a latest of 8:00 holds it there.
  const eight = D(20);
  const dflt = planByWindows({ plan: PROTECT_PLAN, bed: eight, t0: D(18, 40), napsDone: 4, napLength: () => 45, prevKind: 'nap', prevLen: 45 });
  const capped = planByWindows({ plan: PROTECT_PLAN, bed: eight, t0: D(18, 40), napsDone: 4, napLength: () => 45, prevKind: 'nap', prevLen: 45, bounds: { earliest: D(19), latest: D(20) } });
  assert.equal(clock(bedOf(dflt).at), '20:25', 'the default latest is 30 minutes past the target');
  assert.equal(clock(bedOf(capped).at), '20:00');
  assert.equal(Math.round(bedOf(capped).window), 80);
});

test('the bedtime window is validated: both times, earliest first, or neither', () => {
  const ok = cleanSettingsPatch({ windowPlan: { ...PLAN, bedFrom: '19:00', bedTo: '20:00' } }).windowPlan;
  assert.equal(ok.bedFrom, '19:00');
  assert.equal(ok.bedTo, '20:00');
  for (const bad of [{ bedFrom: '19:00' }, { bedTo: '20:00' }, { bedFrom: '20:00', bedTo: '19:00' }, { bedFrom: '7pm', bedTo: '8pm' }, { bedFrom: '19:00', bedTo: '19:00' }]) {
    const plan = cleanSettingsPatch({ windowPlan: { ...PLAN, ...bad } }).windowPlan;
    assert.ok(plan && !('bedFrom' in plan) && !('bedTo' in plan), `${JSON.stringify(bad)} is dropped, the plan stays`);
  }
});

test('predict: a late wake-up keeps bedtime inside the window and says why', () => {
  const nap4 = [nap(D(9), D(9, 45)), nap(D(11, 40), D(12, 25)), nap(D(14, 10), D(14, 55)), nap(D(17, 45), D(18, 30))];
  const settings = { bedtime: '19:30', wake: { time: '07:30', range: 30 }, windowPlan: PROTECT_PLAN };
  const p = predict({ sleeps: [night, ...nap4], baby: BABY, settings, now: D(18, 35) });
  const bed = [p.next, ...p.later].at(-1);
  assert.equal(clock(bed.at), '20:00');
  assert.ok(p.reasons.some((r) => /To keep bedtime from running past 8:00 PM, the last stretch awake is 1h 30m instead of your 1h 45m–2h/.test(r)), p.reasons.join('\n'));
  // With their own latest bedtime of 7:45 the same day is held there, and the explanation names it.
  const own = predict({ sleeps: [night, ...nap4], baby: BABY, settings: { ...settings, windowPlan: { ...PROTECT_PLAN, bedFrom: '18:45', bedTo: '19:45' } }, now: D(18, 35) });
  assert.equal(clock([own.next, ...own.later].at(-1).at), '19:45');
  assert.ok(own.reasons.some((r) => /running past 7:45 PM/.test(r)));
  // Under another priority windows are not bent, but 8:00 PM is still the latest bedtime.
  const cues = predict({ sleeps: [night, ...nap4], baby: BABY, settings: { ...settings, priority: 'cues' }, now: D(18, 35) });
  assert.equal(clock([cues.next, ...cues.later].at(-1).at), '20:00');
});

/* ------------------------------------------------------------------ */
/* Nap time, not nap count                                             */
/* ------------------------------------------------------------------ */

const goalPlan = { ...PROTECT_PLAN, napMin: 180, napMax: 240 };
const dayFrom0 = (len) => planByWindows({ plan: goalPlan, bed: B730, t0: D(7, 30), napLength: () => len, bounds: { latest: D(20) } });
const napTotal = (p) => naps(p).reduce((sum, n) => sum + n.len, 0);

test('the aim is 3 to 4 hours of naps, however many naps that takes', () => {
  for (const len of [40, 45, 50, 60, 75]) {
    const p = dayFrom0(len);
    assert.ok(napTotal(p) >= 180, `${len}-minute naps: ${naps(p).length} naps add up to ${napTotal(p)} minutes`);
    assert.equal(Math.round(p.why.napTotal), Math.round(napTotal(p)), 'and the plan reports the same total');
  }
  // The count is whatever gets there: short naps need more of them, long naps fewer.
  assert.ok(napTotal(dayFrom0(35)) >= 170, 'with 35-minute naps five of them get as close as the day allows');
  assert.equal(naps(dayFrom0(40)).length, 5);
  assert.equal(naps(dayFrom0(60)).length, 4);
  assert.ok(naps(dayFrom0(90)).length <= 4);
});

test('nap time already taken today counts toward the goal', () => {
  // Three 65-minute naps are done by 2:30 PM (195 minutes): the goal is met, so no extra nap is added just for time.
  const met = planByWindows({ plan: goalPlan, bed: B730, t0: D(14, 30), napsDone: 3, napDone: 195, napLength: () => 45, prevKind: 'nap', prevLen: 65, bounds: { latest: D(20) } });
  assert.ok(naps(met).length <= 1, `${naps(met).length} more naps`);
  // The same time of day with only 60 minutes napped so far: it adds nap time to make up for it.
  const behind = planByWindows({ plan: goalPlan, bed: B730, t0: D(13), napsDone: 3, napDone: 60, napLength: () => 45, prevKind: 'nap', prevLen: 20, bounds: { latest: D(20) } });
  assert.ok(naps(behind).length >= 2, `${naps(behind).length} more naps`);
  assert.ok(behind.why.napTotal >= 150, 'and they get her well toward the goal');
});

test('the 8 PM ceiling beats the nap goal: a day that cannot fit the goal says so instead of running late', () => {
  // Woke from the first nap at 11:30 AM after a very late start: not enough day for 3 hours of naps by 8 PM.
  const p = planByWindows({ plan: goalPlan, bed: B730, t0: D(14, 30), napsDone: 1, napDone: 30, napLength: () => 30, prevKind: 'nap', prevLen: 30, bounds: { latest: D(20) } });
  assert.ok(bedOf(p).at <= D(20, 1), `bedtime ${clock(bedOf(p).at)}`);
  assert.ok(p.why.napTotal < 180, 'short of the goal, honestly reported');
});

test('predict: the day\'s nap time is reported against the goal, in numbers and in words', () => {
  const settings = { bedtime: '19:30', wake: { time: '07:30', range: 30 }, windowPlan: PROTECT_PLAN };
  const sleeps = [night, nap(D(9), D(9, 40)), nap(D(11, 35), D(12, 20))];
  const p = predict({ sleeps, baby: BABY, settings, now: D(12, 25) });
  assert.equal(Math.round(p.nap.done), 85);
  assert.ok(p.nap.projected >= 180 && p.nap.projected < 400);
  assert.deepEqual(p.nap.goal, { min: 180, max: 240 });
  assert.ok(p.reasons.some((r) => /^Naps today: 1h 25m so far, about .* which meets your 3h–4h goal/.test(r)), p.reasons.join('\n'));
  assert.ok(!p.reasons.some((r) => /aim is 4|The plan has \d+ naps/.test(r)), 'no nap-count language');
  // While she sleeps, what she has slept so far counts too.
  const asleep = predict({ sleeps: [night, nap(D(9), D(9, 40)), { id: 'o', start: D(11, 35), end: null, kind: 'nap', notes: '' }], baby: BABY, settings, now: D(12, 5) });
  assert.equal(Math.round(asleep.nap.done), 70);
  assert.ok(asleep.nap.projected >= asleep.nap.done);
});

test('even a plan with the nap goal set low or high stays valid', () => {
  assert.equal(planByWindows({ plan: { ...goalPlan, napMin: 0, napMax: 0 }, bed: B730, t0: D(7, 30), napLength: () => 45 }).items.at(-1).kind, 'bedtime');
  assert.ok(naps(planByWindows({ plan: { ...goalPlan, napMin: 300, napMax: 360 }, bed: B730, t0: D(7, 30), napLength: () => 45, bounds: { latest: D(20) } })).length >= 5);
});

/* ------------------------------------------------------------------ */
/* The 8 PM ceiling overrides everything, as the app really runs it    */
/* ------------------------------------------------------------------ */

test('through predict(): 8 PM is never passed under any priority, even with a big nap goal, however late she wakes', () => {
  const bad = [];
  let checked = 0;
  for (const priority of ['protect', 'sleep', 'wake', 'cues']) {
    for (const goal of [{ napMin: 180, napMax: 240 }, { napMin: 360, napMax: 480 }, { napMin: 0, napMax: 0 }]) {
      const settings = { bedtime: '19:30', wake: { time: '07:30', range: 30 }, priority, windowPlan: { ...DEFAULT_WINDOW_PLAN, ...goal, startedAt: D(0) } };
      for (const k of [0, 1, 2, 3, 4]) {
        for (let wake = 10 * 60 + 20; wake <= 18 * 60 + 45; wake += 25) {
          // k - 1 earlier naps of 30 minutes, then the last nap ends at `wake`, 40 minutes long
          const sleeps = [night];
          for (let i = 0; i < k - 1; i++) sleeps.push(nap(D(8 + i), D(8, 30) + i * HOUR));
          if (k) sleeps.push(nap(D(0) + (wake - 40) * MIN, D(0) + wake * MIN));
          if (k && sleeps.length > 1 && sleeps.at(-2).end > sleeps.at(-1).start) continue;
          const p = predict({ sleeps, baby: BABY, settings, now: D(0) + (wake + 3) * MIN });
          const bed = [p.next, ...p.later].at(-1);
          checked++;
          if (bed.kind !== 'bedtime' || bed.at > D(20) + 30_000) bad.push(`${priority} goal ${goal.napMin} k=${k} woke ${clock(D(0) + wake * MIN)}: ${bed.kind} ${clock(bed.at)}`);
        }
      }
    }
  }
  assert.ok(checked > 300, `only ${checked} cases ran`);
  assert.deepEqual(bad, []);
});

test('through predict() while she is asleep: the plan for after waking holds the 8 PM ceiling too', () => {
  const bad = [];
  for (const priority of ['protect', 'cues']) {
    const settings = { bedtime: '19:30', wake: { time: '07:30', range: 30 }, priority, windowPlan: { ...DEFAULT_WINDOW_PLAN, napMin: 360, napMax: 480, startedAt: D(0) } };
    for (let start = 13 * 60; start <= 17 * 60 + 30; start += 30) {
      const sleeps = [night, nap(D(9), D(9, 40)), { id: 'o', start: D(0) + start * MIN, end: null, kind: 'nap', notes: '' }];
      const p = predict({ sleeps, baby: BABY, settings, now: D(0) + (start + 15) * MIN });
      if (p.expectedWake > D(18, 45)) continue;
      const bed = p.after.at(-1);
      if (bed.kind !== 'bedtime' || bed.at > D(20) + 30_000) bad.push(`${priority} napping from ${clock(D(0) + start * MIN)}: ${bed.kind} ${clock(bed.at)}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('a bedtime set later than 8 PM is still the family\'s own call: the ceiling is 8 PM or the target, whichever is later', () => {
  const settings = { bedtime: '20:30', wake: { time: '07:30', range: 30 }, windowPlan: { ...DEFAULT_WINDOW_PLAN, startedAt: D(0) } };
  const p = predict({ sleeps: [night], baby: BABY, settings, now: D(7, 40) });
  const bed = [p.next, ...p.later].at(-1);
  assert.ok(bed.at <= D(20, 31), clock(bed.at));
});
