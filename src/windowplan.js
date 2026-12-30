// Your own wake windows. Instead of learning her windows from the log, the family can set them
// (wake window 1 after the morning wake-up, window 2 after nap 1, and so on, then a final window before
// bed) and treat them as a short experiment: Napberry plans the day from them, recalculates after every
// actual nap, and after the trial reviews how settling, nap length and mood went before suggesting any
// change.
//
// The rules it follows (all of them come from the family's own plan):
//   - the next sleep is her last wake plus the plan's window for that point in the day
//   - aim for a day's worth of nap TIME (3 to 4 hours at her age), however many naps that takes: the count
//     is whatever reaches that goal and still ends the day by the latest bedtime
//   - the latest bedtime (8:00 PM unless the family says otherwise) is firm; a bridge nap, if needed, is 15-25 minutes
//   - the sleep routine starts a set number of minutes before the predicted sleep time
//   - a short nap does not shorten the next window on its own; only a nap she woke from fussy does
//     (a little), and clear sleepy cues are acted on by starting the routine sooner
//   - nothing here cuts a nap short or limits daytime sleep to reach a nap count
//
// Pure functions, like the rest of the planner.

import { MIN, DAY, clamp } from './time.js';

export const BRIDGE_LEN = 20; // a bridge nap is 15-25 minutes
const MAX_NAPS = 10;
const SHORT_NAP = 30; // minutes; only a nap this short that she woke from fussy shortens the next window
const SHORTEN_BY = 10;
const HOLD = 15; // minutes either side of the target that count as holding bedtime when it is protected
const LATEST = 30; // when bedtime is protected it is never planned more than this many minutes after the target...
const FINAL_FLOOR = 60; // ...even if that means a final window as short as this (she has to be awake some time after the last nap)
const FINAL_STRETCH = 15; // and to avoid a too-early bedtime the final window may run this much past its top

/** How much each way the plan can miss its bedtime target costs, in "minutes" of badness. */
const COST = {
  early: 0.5, // an earlier bedtime is the gentler miss
  late: 1.5,
  tooEarly: 2, // earlier than the family said they would allow
  bridge: 25,
  hold: 1.5, // missing the bedtime target by a minute, either way, when the family wants bedtime held
  pastLatest: 12, // per minute past the latest bedtime the family will accept...
  pastLatestFlat: 10000, // ...and a flat penalty on top, so any day that ends in time beats any that doesn't: the ceiling is firm
  finalShort: 0.3, // a final window a minute shorter than hers, to keep bedtime from running late
  finalLong: 0.5, // or a minute longer, to keep it from coming too early
  stretch: 0.5, // making a later window a minute longer than her plan: she is already awake long, so this costs more
  shrink: 0.2, // making it a minute shorter: cheaper than missing bedtime, dearer than not bending
  napShort: 1, // per minute the day's nap time falls short of the goal
  napEach: 3, // a tie goes to fewer naps; there is no preference for a count otherwise
  manyNaps: 60, // per nap beyond six: a day of tiny naps is not what is wanted either
};

export const DEFAULT_WINDOW_PLAN = {
  windows: [90, 95, 100, 105, 105],
  final: { min: 105, max: 120 },
  lead: 10, // start the routine this many minutes before the predicted sleep
  earlier: 60, // bedtime may land up to this many minutes before the target
  flex: 15, // when bedtime is protected, each later window may bend this many minutes to hold it (0 = never)
  napMin: 180, // the goal for the day's nap time: 3 to 4 hours
  napMax: 240,
  grow: 'suggest', // as she grows: 'suggest' new windows at each step, 'auto' update them, or 'off'
  trialDays: 3,
};

/** The latest bedtime unless the family says otherwise: 8:00 PM, in minutes after midnight. */
export const DEFAULT_LATEST_BED = 20 * 60;

const hourOf = (ms) => {
  const d = new Date(ms);
  return d.getHours() + d.getMinutes() / 60;
};

/** The window (minutes awake) that comes after `napsDone` naps today: window 1 after waking, 2 after nap 1... */
export const windowAfter = (plan, napsDone) => plan.windows[Math.min(napsDone, plan.windows.length - 1)];

/**
 * Plan from `t0` (when she woke) to bedtime.
 *
 *   napsDone    naps already taken today (0 after the morning wake-up)
 *   napDone     minutes of nap time already taken today (counts toward the plan's nap-time goal)
 *   bed         target bedtime (ms)
 *   plan        the window plan (see DEFAULT_WINDOW_PLAN)
 *   napLength   (hour) -> how long a nap starting then usually runs
 *   prevLen / prevKind / prevMood   about the nap that just ended
 *
 * Returns the same kind of items as the learned planner (naps, then a bedtime) plus `routineAt`
 * (when to start the routine), and `why` for the explanation.
 */
export function planByWindows({ t0, napsDone = 0, napDone = 0, bed, plan, napLength, prevLen = null, prevKind = 'night', prevMood = null, bounds = {} }) {
  const lead = plan.lead * MIN;
  const flex = Math.max(0, plan.flex ?? 0);
  const protect = flex > 0;
  // The earliest and latest bedtime the family will accept (ms), if they said; else the target minus `earlier`
  // and, when bedtime is protected, plus 30 minutes. A latest bedtime, once given, is firm whatever the priority.
  const earliestBed = bounds.earliest ?? bed - plan.earlier * MIN;
  const latestBed = bounds.latest ?? (protect ? bed + LATEST * MIN : Infinity);
  const napMin = plan.napMin ?? 0;

  // `shifts[j]` bends window j (minutes). Only windows after the next one ever bend: the next one is the
  // one she is in right now.
  const simulate = (total, bridge, shifts = {}) => {
    let t = t0;
    const naps = [];
    for (let j = napsDone; j < total; j++) {
      let window = windowAfter(plan, j) + (shifts[j] ?? 0);
      // A short nap does not shorten the next window by itself. Only one she woke fussy from does, a little.
      if (j === napsDone && prevKind === 'nap' && prevLen != null && prevLen < SHORT_NAP && prevMood === 'fussy') {
        window = Math.max(60, window - SHORTEN_BY);
      }
      const at = t + window * MIN;
      const isLast = j === total - 1;
      const len = isLast && bridge ? BRIDGE_LEN : napLength(hourOf(at));
      naps.push({
        kind: 'nap',
        number: j + 1,
        at,
        end: at + len * MIN,
        len,
        window,
        natural: windowAfter(plan, j),
        routineAt: at - lead,
        bridge: isLast && bridge,
      });
      t = at + len * MIN;
    }
    return { naps, finalWake: t };
  };

  const evaluate = (total, bridge) => {
    const shifts = {};
    let sim = simulate(total, bridge, shifts);
    const flexible = [];
    for (let j = napsDone + 1; j < total; j++) flexible.push(j);
    if (protect && flexible.length) {
      // Protecting bedtime: if the day would end outside the range her final window can reach from the target,
      // spread the difference over the later windows, a little each (never more than `flex`).
      // Bedtime within HOLD of the target is held; the windows only bend as far as that edge, no further.
      const lo = bed - (HOLD + plan.final.max) * MIN;
      const hi = bed + (HOLD - plan.final.min) * MIN;
      for (let pass = 0; pass < 3; pass++) {
        const delta = (clamp(sim.finalWake, lo, hi) - sim.finalWake) / MIN;
        if (Math.abs(delta) < 0.5) break;
        for (const j of flexible) shifts[j] = Math.round(clamp((shifts[j] ?? 0) + delta / flexible.length, -flex, flex));
        sim = simulate(total, bridge, shifts);
      }
    }
    const bent = flexible.reduce((sum, j) => sum + Math.abs(shifts[j] ?? 0), 0);
    const stretched = flexible.reduce((sum, j) => sum + Math.max(0, shifts[j] ?? 0), 0);
    const bedMin = sim.finalWake + plan.final.min * MIN;
    const bedMax = sim.finalWake + plan.final.max * MIN;
    let at = clamp(bed, bedMin, bedMax);
    // The latest bedtime is firm: if the final window can't hold it, the final window gives (down to an hour).
    if (at > latestBed) at = Math.max(latestBed, sim.finalWake + FINAL_FLOOR * MIN);
    else if (protect && at < earliestBed) at = Math.min(earliestBed, sim.finalWake + (plan.final.max + FINAL_STRETCH) * MIN);
    const offset = (at - bed) / MIN;
    const finalWindow = (at - sim.finalWake) / MIN;
    const napTotal = napDone + sim.naps.reduce((sum, n) => sum + n.len, 0);

    let cost = offset < 0 ? (protect ? COST.hold : COST.early) * -offset : (protect ? COST.hold : COST.late) * offset;
    cost += COST.stretch * stretched + COST.shrink * (bent - stretched);
    // Half a minute of slack so rounding in a nap length can't turn an exactly-on-time day into a breach.
    if (at > latestBed + 0.5 * MIN) cost += COST.pastLatestFlat;
    if (at > latestBed) cost += (COST.pastLatest * (at - latestBed)) / MIN;
    if (protect && at < earliestBed) cost += (COST.tooEarly * (earliestBed - at)) / MIN;
    if (finalWindow < plan.final.min) cost += COST.finalShort * (plan.final.min - finalWindow);
    if (finalWindow > plan.final.max) cost += COST.finalLong * (finalWindow - plan.final.max);
    if (napTotal < napMin) cost += COST.napShort * (napMin - napTotal);
    cost += COST.napEach * (total - napsDone) + COST.manyNaps * Math.max(0, total - 6);
    if (bridge) cost += COST.bridge;
    return { total, bridge, sim, at, offset, cost, bedMin, bedMax, bent, napTotal };
  };

  let best = null;
  const from = napsDone;
  const to = Math.min(MAX_NAPS, Math.max(napsDone, 4) + 3);
  for (let total = from; total <= to; total++) {
    for (const bridge of total > napsDone ? [false, true] : [false]) {
      const c = evaluate(total, bridge);
      if (!best || c.cost < best.cost - 1e-9) best = c; // a tie goes to fewer naps, and to no bridge nap
    }
  }

  const items = [
    ...best.sim.naps,
    {
      kind: 'bedtime',
      at: best.at,
      desired: bed,
      offset: best.offset,
      window: (best.at - best.sim.finalWake) / MIN,
      natural: plan.final.min,
      routineAt: best.at - lead,
    },
  ];
  return {
    items,
    ok: true,
    tooLate: false,
    windowPct: 0,
    landing: best.at,
    overshoot: best.offset,
    why: {
      totalNaps: best.total,
      bridge: best.bridge,
      offset: best.offset,
      finalWake: best.sim.finalWake,
      bedMin: best.bedMin,
      bedMax: best.bedMax,
      bent: best.bent,
      napTotal: best.napTotal, // the day's nap time if she sleeps as predicted (minutes), counting what is already done
    },
  };
}

/* ------------------------------------------------------------------ */
/* The trial                                                           */
/* ------------------------------------------------------------------ */

/**
 * How the trial is going, and (only once it is over) what the numbers suggest.
 *
 *   day       which day of the trial it is (1-based, capped at its length)
 *   finished  the trial period has passed
 *   stats     naps, average length, share of short naps, how she settled, how she woke, and how close the
 *             actual wake windows were to the plan
 *   advice    [] while the trial is running; after it, what to try next (general guidance, never automatic)
 */
export function evaluateWindowPlan({ sleeps, plan, now }) {
  const days = plan.trialDays ?? 3;
  const startedAt = plan.startedAt ?? now;
  const day = clamp(Math.floor((now - startedAt) / DAY) + 1, 1, days);
  const finished = now - startedAt >= days * DAY;
  const endsAt = startedAt + days * DAY;

  const done = sleeps.filter((s) => s.end != null && s.end > s.start).sort((a, b) => a.start - b.start);
  const naps = [];
  for (let i = 0; i < done.length; i++) {
    const s = done[i];
    if (s.kind !== 'nap' || s.start < startedAt || s.start >= endsAt) continue;
    const prev = done[i - 1];
    const windowMin = prev ? (s.start - prev.end) / MIN : null;
    naps.push({ len: (s.end - s.start) / MIN, settle: s.flags?.settle ?? 0, mood: s.flags?.mood ?? null, windowMin });
  }

  const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const recordedMood = naps.filter((n) => n.mood);
  const stats = {
    naps: naps.length,
    avgLen: mean(naps.map((n) => n.len)),
    shortShare: naps.length ? naps.filter((n) => n.len < SHORT_NAP).length / naps.length : null,
    settle: {
      easy: naps.filter((n) => n.settle === 0).length,
      slow: naps.filter((n) => n.settle === 1).length,
      failed: naps.filter((n) => n.settle === 2).length,
    },
    mood: { happy: recordedMood.filter((n) => n.mood === 'happy').length, fussy: recordedMood.filter((n) => n.mood === 'fussy').length, unrecorded: naps.length - recordedMood.length },
    avgWindow: mean(naps.map((n) => n.windowMin).filter((w) => w != null && w >= 20 && w <= 240)),
  };

  const advice = [];
  if (finished) {
    if (stats.naps < 6) {
      advice.push('Fewer than 6 naps were logged in the trial, which is too few to judge. Keep these windows for another 3 days, and tap "How did it go?" after naps.');
    } else if (recordedMood.length < stats.naps / 2) {
      advice.push(`Only ${recordedMood.length} of ${stats.naps} naps have a note on how she woke, so the review can't tell whether windows are working. Tap "How did it go?" after each nap for the next 3 days, and keep these windows.`);
    } else {
      const hardShare = stats.settle.slow + stats.settle.failed ? (stats.settle.slow + stats.settle.failed) / stats.naps : 0;
      const fussyShare = recordedMood.length ? stats.mood.fussy / recordedMood.length : null;
      const avg = stats.avgLen;
      if (hardShare >= 0.5) {
        if (avg < 35 || (fussyShare ?? 0) >= 0.4) {
          advice.push('Settling was hard, naps were short and she was not always happy waking. She may be getting overtired before sleep, so you could try each window about 5 minutes shorter for the next 3 days.');
        } else if (avg >= 45 && (fussyShare ?? 0) < 0.25) {
          advice.push('Settling was hard even though naps were good and she woke happy. She may not be tired enough yet when the routine starts, so you could try each window about 5 minutes longer for the next 3 days.');
        } else {
          advice.push('Settling was hard and the naps and moods were mixed, so there is no clear direction. Keep these windows another 3 days, and start the routine sooner when she shows clear sleepy cues.');
        }
      } else if (avg >= 40) {
        advice.push('Settling was mostly easy and naps were a good length. These windows are working, so keep them.');
      } else {
        advice.push('Settling was mostly easy, but naps were short (about ' + Math.round(avg) + ' minutes). The windows look fine; short naps at this age often lengthen on their own, and a fifth nap covers the day meanwhile.');
      }
    }
    if (stats.avgWindow != null && Math.abs(stats.avgWindow - mean(plan.windows)) > 15) {
      advice.push(`Her actual windows averaged about ${Math.round(stats.avgWindow)} minutes against a plan averaging ${Math.round(mean(plan.windows))}, so the plan was not followed closely and the results may say less than they seem to.`);
    }
  }
  return { day, days, finished, startedAt, endsAt, stats, advice };
}
