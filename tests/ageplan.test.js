import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AGE_TABLE, SOURCES, LAST_MONTH, ageProfile, growthStep, applyGrowth } from '../src/ageplan.js';
import { DEFAULT_WINDOW_PLAN } from '../src/windowplan.js';
import { cleanSettings, cleanSettingsPatch } from '../src/settings.js';
import { DAY } from '../src/time.js';
import { at } from './helpers.js';

// A baby who turns 4 months on 2026-12-01 (months are 30.44 days long in time.js; birth is set so she is 4.0 then).
const BIRTH = at(2026, 8, 1);
const AT = (months) => BIRTH + months * 30.4375 * DAY;
const PLAN = { ...DEFAULT_WINDOW_PLAN, startedAt: AT(4) };

test('the age table covers 4 to 12 months and says where it comes from', () => {
  assert.deepEqual(AGE_TABLE.map((r) => r.month), [4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.equal(LAST_MONTH, 12);
  for (let i = 1; i < AGE_TABLE.length; i++) {
    assert.ok(AGE_TABLE[i].window > AGE_TABLE[i - 1].window, 'typical windows only get longer');
    assert.ok(AGE_TABLE[i].nap[1] <= AGE_TABLE[i - 1].nap[1], 'and the usual nap time only gets shorter');
  }
  assert.deepEqual(AGE_TABLE[0].nap, [180, 240], 'at 4 months: 3 to 4 hours of naps, the goal this plan was made for');
  assert.ok(SOURCES.length >= 4 && SOURCES.every(([label, url]) => label && /^https:\/\//.test(url)));
  assert.ok(SOURCES.some(([label]) => /American Academy of Sleep Medicine/.test(label)));
});

test('between months the profile is interpolated, and it holds still outside the table', () => {
  assert.equal(Math.round(ageProfile(4).window), 105);
  assert.equal(Math.round(ageProfile(5).window), 130);
  assert.equal(Math.round(ageProfile(4.5).window), 118);
  assert.deepEqual(ageProfile(4.5).nap.map(Math.round), [173, 233]);
  assert.equal(Math.round(ageProfile(3).window), 105, 'younger than the table: the first row');
  assert.equal(Math.round(ageProfile(20).window), 220, 'older: the last row');
  assert.deepEqual(ageProfile(6).naps, [3, 3]);
  assert.deepEqual(ageProfile(10).naps, [2, 2]);
});

test('at the age the plan was set for, nothing is due', () => {
  const s = growthStep({ plan: PLAN, birth: BIRTH, now: AT(4.1) });
  assert.equal(s.due, false);
  assert.equal(s.windowDelta, 0);
  assert.equal(s.napDelta, 0);
});

test('a month later the typical window has moved: windows +25, nap goal −15', () => {
  const s = growthStep({ plan: PLAN, birth: BIRTH, now: AT(5) });
  assert.equal(s.due, true);
  assert.equal(s.windowDelta, 25);
  assert.equal(s.napDelta, -15);
  const next = applyGrowth(PLAN, s);
  assert.deepEqual(next.windows, [115, 120, 125, 130, 130]);
  assert.deepEqual(next.final, { min: 130, max: 145 });
  assert.equal(next.napMin, 165);
  assert.equal(next.napMax, 225);
  assert.equal(next.growSnooze, undefined);
  // Her own shape is kept: the gaps between her windows are the same.
  assert.deepEqual(next.windows.map((w, i) => w - PLAN.windows[i]), [25, 25, 25, 25, 25]);
  // Right after taking the step, nothing more is due.
  assert.equal(growthStep({ plan: next, birth: BIRTH, now: AT(5) }).due, false);
  // And the next month moves it again from where it got to.
  const six = growthStep({ plan: next, birth: BIRTH, now: AT(6) });
  assert.equal(six.windowDelta, 25);
  assert.deepEqual(applyGrowth(next, six).windows, [140, 145, 150, 155, 155]);
});

test('a small change waits: it takes 10 minutes of window or 15 of nap goal to be worth a step', () => {
  assert.equal(growthStep({ plan: PLAN, birth: BIRTH, now: AT(4.2) }).due, false, 'about 5 minutes: not yet');
  const s = growthStep({ plan: PLAN, birth: BIRTH, now: AT(4.4) });
  assert.equal(s.due, true);
  assert.equal(s.windowDelta, 10);
  assert.equal(s.napDelta, 0, 'the nap goal has not moved enough to change');
});

test('stepping along every few days never loses or invents change: it ends where the table says', () => {
  let plan = PLAN;
  for (let m = 4; m <= 9; m += 0.1) {
    const step = growthStep({ plan, birth: BIRTH, now: AT(m) });
    if (step.due) plan = applyGrowth(plan, step);
  }
  const want = ageProfile(9).window - ageProfile(4).window;
  const got = plan.windows[0] - PLAN.windows[0];
  assert.ok(Math.abs(got - want) <= 10, `moved ${got} against ${want}`);
  assert.ok(plan.windows.every((w, i) => w - PLAN.windows[i] === got), 'every window moved the same');
});

test('a plan from before growth existed is taken to be set for her age when it started', () => {
  const old = { windows: [90, 95, 100, 105, 105], final: { min: 105, max: 120 }, lead: 10, earlier: 60, startedAt: AT(4) };
  assert.equal(growthStep({ plan: old, birth: BIRTH, now: AT(4.1) }).due, false);
  assert.equal(growthStep({ plan: old, birth: BIRTH, now: AT(5) }).windowDelta, 25);
  // With no start time at all, it is taken to be right for her age now, so nothing is due.
  assert.equal(growthStep({ plan: { ...old, startedAt: undefined }, birth: BIRTH, now: AT(7) }).due, false);
});

test('past 12 months the guide has nothing more to say', () => {
  const s = growthStep({ plan: PLAN, birth: BIRTH, now: AT(14) });
  assert.equal(s.beyond, true);
});

test('the growth settings are validated and old plans get the defaults', () => {
  const clean = cleanSettings({ windowPlan: { windows: [90, 95, 100], final: { min: 105, max: 120 } } }).windowPlan;
  assert.equal(clean.grow, 'suggest');
  assert.equal(clean.napMin, 180);
  assert.equal(clean.napMax, 240);
  assert.ok(!('basisWw' in clean) && !('growSnooze' in clean));
  const kept = cleanSettingsPatch({ windowPlan: { windows: [90, 95, 100], final: { min: 105, max: 120 }, grow: 'auto', napMin: 150, napMax: 210, basisWw: 130, basisNap: 195, growSnooze: 12345 } }).windowPlan;
  assert.equal(kept.grow, 'auto');
  assert.deepEqual([kept.napMin, kept.napMax, kept.basisWw, kept.basisNap, kept.growSnooze], [150, 210, 130, 195, 12345]);
  const bad = cleanSettingsPatch({ windowPlan: { windows: [90, 95, 100], final: { min: 105, max: 120 }, grow: 'sometimes', napMin: 300, napMax: 100, basisWw: 5 } }).windowPlan;
  assert.equal(bad.grow, 'suggest');
  assert.deepEqual([bad.napMin, bad.napMax], [180, 240], 'a goal whose top is below its bottom falls back');
  assert.ok(!('basisWw' in bad));
});

test('7 to 9 months: 2 to 3 hours of daytime naps, both in the table and after growing up from 4 months', () => {
  for (const m of [7, 8, 9]) assert.deepEqual(AGE_TABLE.find((r) => r.month === m).nap, [120, 180], `${m} months`);
  for (const m of [7, 7.5, 8, 8.5, 9]) assert.deepEqual(ageProfile(m).nap.map(Math.round), [120, 180], `${m} months, interpolated`);
  // The plan from 4 months (3-4 hours) lands on 2-3 hours by 7 months and stays there through 9 months.
  let plan = PLAN;
  const seen = {};
  for (let m = 4; m <= 9.01; m += 0.05) {
    const step = growthStep({ plan, birth: BIRTH, now: AT(m) });
    if (step.due) plan = applyGrowth(plan, step);
    seen[Math.round(m * 2) / 2] = [plan.napMin, plan.napMax];
  }
  for (const m of [7, 7.5, 8, 8.5, 9]) assert.ok(Math.abs(seen[m][0] - 120) <= 5 && Math.abs(seen[m][1] - 180) <= 5, `${m} months: ${seen[m]}`);
});
