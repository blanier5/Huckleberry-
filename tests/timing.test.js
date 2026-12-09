import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeTiming } from '../src/timing.js';
import { MIN } from '../src/time.js';
import { at } from './helpers.js';

const T = (h, m = 0) => at(2026, 12, 9, h, m);

// On the family's own wake-window plan: predicted sleep 8:51, routine at 8:41, "late" colour after 9:01.
const planned = { kind: 'nap', at: T(8, 51), routineAt: T(8, 41), earliest: T(8, 41), latest: T(8, 51) + 10 * MIN };

test('"past the planned sleep time" counts from the time shown on the card', () => {
  // The reported case: the card said 8:51 and "8m past" when it was really 9:09, 18 minutes after 8:51.
  const t = describeTiming(planned, T(9, 9));
  assert.equal(t.text, '18m past the planned sleep time');
  assert.equal(t.late, true);
});

test('on the plan: routine countdown, routine now, then minutes past the planned sleep', () => {
  assert.deepEqual(describeTiming(planned, T(8, 30)), { text: 'Start the routine in 11 min', late: false });
  assert.deepEqual(describeTiming(planned, T(8, 45)), { text: 'Start the routine now', late: false });
  assert.deepEqual(describeTiming(planned, T(8, 51)), { text: 'Start the routine now', late: false });
  assert.deepEqual(describeTiming(planned, T(8, 52)), { text: '1m past the planned sleep time', late: false });
  assert.deepEqual(describeTiming(planned, T(9, 1)), { text: '10m past the planned sleep time', late: false }, 'still inside the grace period');
  assert.deepEqual(describeTiming(planned, T(9, 2)), { text: '11m past the planned sleep time', late: true });
});

test('bedtime says bedtime', () => {
  const bed = { kind: 'bedtime', at: T(20), routineAt: T(19, 50), earliest: T(19, 50), latest: T(20, 10) };
  assert.equal(describeTiming(bed, T(20, 25)).text, '25m past the planned bedtime');
});

test('without the plan nothing changes: sweet spot wording, counted from the end of the sweet spot', () => {
  const nap = { kind: 'nap', at: T(10), earliest: T(9, 45), latest: T(10, 15) };
  assert.deepEqual(describeTiming(nap, T(9, 0)), { text: 'in 1h', late: false });
  assert.deepEqual(describeTiming(nap, T(10)), { text: 'Sweet spot is now', late: false });
  assert.deepEqual(describeTiming(nap, T(10, 30)), { text: '15m past the sweet spot', late: true });
  const bed = { kind: 'bedtime', at: T(20), earliest: T(19, 50), latest: T(20, 10) };
  assert.equal(describeTiming(bed, T(20)).text, 'Bedtime is now');
  assert.equal(describeTiming(bed, T(20, 30)).text, '20m past the ideal bedtime');
});
