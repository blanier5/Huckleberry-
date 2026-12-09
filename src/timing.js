// What the "next nap" card says about how close the time is. Pure, so it can be tested.

import { MIN, fmtDuration, fmtRelative } from './time.js';

/**
 * item: a planned nap or bedtime with `at` (the predicted sleep time), `earliest`/`latest` (the sweet
 * spot, or the routine start to a few minutes after sleep), and `routineAt` when the family's own wake
 * window plan is on.
 *
 * Returns { text, late }. "Past" always counts from the time shown on the card (`at` on the wake-window
 * plan), so "8:51" and "18m past" agree; `late` only changes the colour once the grace period is over.
 */
export function describeTiming(item, now) {
  if (item.routineAt != null) {
    // On the family's own wake-window plan the cue is the routine, a little before the predicted sleep.
    if (now < item.routineAt) return { text: `Start the routine ${fmtRelative(item.routineAt, now)}`, late: false };
    if (now <= item.at) return { text: 'Start the routine now', late: false };
    return { text: `${fmtDuration((now - item.at) / MIN)} past the planned ${item.kind === 'bedtime' ? 'bedtime' : 'sleep time'}`, late: now > item.latest };
  }
  const word = item.kind === 'bedtime' ? 'ideal bedtime' : 'sweet spot';
  if (now < item.earliest) return { text: fmtRelative(item.at, now), late: false };
  if (now <= item.latest) return { text: item.kind === 'bedtime' ? 'Bedtime is now' : 'Sweet spot is now', late: false };
  return { text: `${fmtDuration((now - item.latest) / MIN)} past the ${word}`, late: true };
}
