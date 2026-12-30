// What a baby typically needs as she grows, and how to move her own wake windows with it.
//
// The table is a summary of published guidance for 4 to 12 months, not a prescription. Sources differ
// from each other by a good margin, so each number is a middle of the ranges they give:
//   - total sleep: 12-16 hours in 24 for 4-12 months, naps included (American Academy of Sleep Medicine)
//   - wake windows: Huckleberry's age guides, Cradlewise, The Bump, Pampers, Hatch
//       4 mo about 1.5-2.25 h; 5 mo 2-2.5 h; 6 mo 2-3 h; 7-8 mo 2.25-3.5 h; 9 mo 2.75-3.75 h;
//       10 mo 3-3.75 h; 12 mo 3.25-4 h
//   - nap time and count: 3-4 naps (about 3-4 h) at 4-5 months, 3 naps (2.5-3.5 h) at 6, 2-3 naps (2-3 h)
//       at 7-8, then 2 naps (2-3 h) from about 9 months to 12
//   - bedtime: about 7:00-7:30 PM is typical through the first year; 6:30-8:00 PM is the usual spread
//
// Her own windows stay hers. Growing up moves them by the change in the typical window, so a baby who
// runs a little shorter or longer than the table keeps doing so.

import { ageInMonths, clamp } from './time.js';

/** month, the typical wake window (minutes), the usual daytime nap goal [min, max] (minutes), usual naps [low, high]. */
export const AGE_TABLE = [
  { month: 4, window: 105, nap: [180, 240], naps: [3, 5] },
  { month: 5, window: 130, nap: [165, 225], naps: [3, 4] },
  { month: 6, window: 155, nap: [150, 210], naps: [3, 3] },
  { month: 7, window: 170, nap: [120, 180], naps: [2, 3] },
  { month: 8, window: 175, nap: [120, 180], naps: [2, 3] },
  { month: 9, window: 190, nap: [120, 180], naps: [2, 2] },
  { month: 10, window: 200, nap: [120, 180], naps: [2, 2] },
  { month: 11, window: 205, nap: [120, 180], naps: [2, 2] },
  { month: 12, window: 220, nap: [120, 180], naps: [2, 2] },
];
export const LAST_MONTH = AGE_TABLE.at(-1).month;

export const SOURCES = [
  ['American Academy of Sleep Medicine: 12-16 hours of sleep a day for 4-12 months', 'https://aasm.org/advocacy/position-statements/child-sleep-duration-health-advisory/'],
  ['Huckleberry: 5 months', 'https://huckleberrycare.com/5-month-old-sleep-schedule-and-development'],
  ['Huckleberry: 6 months', 'https://huckleberrycare.com/6-month-old-sleep-schedule-and-development'],
  ['Huckleberry: 9 months', 'https://huckleberrycare.com/9-month-old-sleep-schedule-and-development'],
  ['Huckleberry: 12 months', 'https://huckleberrycare.com/12-month-old-sleep-schedule-and-development'],
  ['Cradlewise: wake windows 4-9 months', 'https://cradlewise.com/en-CA/tools/baby-wake-window-calculator'],
];

const round5 = (m) => Math.round(m / 5) * 5;
const lerp = (a, b, t) => a + (b - a) * t;
const mid = ([a, b]) => (a + b) / 2;

/** The typical window, nap goal and nap count for an age in months (between table rows it is interpolated). */
export function ageProfile(months) {
  const age = clamp(months, AGE_TABLE[0].month, LAST_MONTH);
  let i = 0;
  while (i < AGE_TABLE.length - 2 && age >= AGE_TABLE[i + 1].month) i++;
  const a = AGE_TABLE[i];
  const b = AGE_TABLE[i + 1];
  const t = (age - a.month) / (b.month - a.month);
  return {
    months: age,
    window: lerp(a.window, b.window, t),
    nap: [lerp(a.nap[0], b.nap[0], t), lerp(a.nap[1], b.nap[1], t)],
    naps: t < 0.5 ? a.naps : b.naps,
  };
}

/**
 * Where the plan stands against her age, and what growing up would change.
 *
 * The plan remembers the typical window and nap goal it was last brought in line with (`basisWw`,
 * `basisNap`); a plan from before this existed is taken to have been set for her age when it started.
 * A step is due once the typical window has moved by 10 minutes, or the typical nap goal by 15, and it
 * moves every window and the final window by the same amount (to the nearest 5 minutes).
 */
export function growthStep({ plan, birth, now }) {
  const age = ageInMonths(birth, now);
  const startAge = ageInMonths(birth, plan.startedAt ?? now);
  const basisWw = plan.basisWw ?? ageProfile(startAge).window;
  const basisNap = plan.basisNap ?? mid(ageProfile(startAge).nap);
  const profile = ageProfile(age);
  const windowDelta = round5(profile.window - basisWw);
  const napDelta = round5(mid(profile.nap) - basisNap);
  const moveWindows = Math.abs(windowDelta) >= 10 ? windowDelta : 0;
  const moveNap = Math.abs(napDelta) >= 15 ? napDelta : 0;
  return {
    age,
    profile,
    basisWw,
    basisNap,
    windowDelta: moveWindows,
    napDelta: moveNap,
    due: moveWindows !== 0 || moveNap !== 0,
    // Past 12 months this table has nothing more to say (one nap at 15-18 months is a bigger change than shifting windows).
    beyond: age > LAST_MONTH + 0.5,
  };
}

/** The plan after taking a growth step: windows and final window moved, nap goal moved, and the basis remembered. */
export function applyGrowth(plan, step) {
  const w = (m) => clamp(m + step.windowDelta, 30, 240);
  return {
    ...plan,
    windows: plan.windows.map(w),
    final: { min: w(plan.final.min), max: w(plan.final.max) },
    napMin: clamp((plan.napMin ?? 180) + step.napDelta, 0, 480),
    napMax: clamp((plan.napMax ?? 240) + step.napDelta, 0, 480),
    basisWw: step.basisWw + step.windowDelta,
    basisNap: step.basisNap + step.napDelta,
    growSnooze: undefined,
  };
}
