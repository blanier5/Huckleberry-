// Nap alerts: a push notification when the nap sweet spot starts, even with Napberry closed.
//
// A phone can't wake itself, so there are two halves. This file is the phone's half: it works out
// when the next sweet spot starts (the same prediction you see on Today) and leaves one note about
// it in the family's Supabase project, and it turns alerts on or off for this phone. The other half
// (supabase/push.sql and supabase/functions/napberry-push) delivers the note at the right minute
// to every phone that turned alerts on.
//
// Every phone that logs something recomputes the note, so it always follows the latest wake-up,
// and a phone that hasn't caught up yet can't overwrite a newer note (see `dataBasis`).

import { HOUR, MIN, fmtClock } from './time.js';
import { SyncError } from './sync.js';
import { defaultStorage } from './store.js';

/** How far ahead a sweet spot is worth announcing; the database refuses anything beyond 12 hours. */
const HORIZON = 8 * HOUR;
const RECHECK_MS = 5 * MIN;
const SETUP_RETRY_MS = 10 * MIN;
const INTENT_KEY = 'napberry:alerts:v1';
const RECHECK_SOON_MS = 15_000;

/** Is this push subscription made for the key the database gave out? (Unknown counts as yes.) */
function sameKey(sub, wanted) {
  const have = sub?.options?.applicationServerKey ? new Uint8Array(sub.options.applicationServerKey) : null;
  return !have || (have.length === wanted.length && have.every((b, i) => b === wanted[i]));
}

/**
 * What to tell the family's phones. { action: 'set', fireAt, title, body } while she is awake and the
 * next thing is a nap whose sweet spot hasn't started; { action: 'clear' } otherwise (she is asleep,
 * bedtime is next, or the sweet spot is already here, which Today shows without an alert).
 */
export function planAlert({ prediction: p, baby, now }) {
  const next = p?.mode === 'awake' ? p.next : null;
  if (!next || next.kind !== 'nap') return { action: 'clear' };
  const fireAt = Math.round(next.earliest / MIN) * MIN;
  if (fireAt <= now + 30_000 || fireAt - now > HORIZON) return { action: 'clear' };
  const name = String(baby?.name ?? '').trim() || 'Baby';
  const which = next.bridge ? 'Short bridge nap' : `Nap ${next.number}`;
  if (next.routineAt != null) {
    // The family's own wake-window plan: the alert is for starting the sleep routine, a little before sleep.
    return {
      action: 'set',
      fireAt,
      title: `Time to start ${name}'s nap routine`,
      body: `${which}: start the routine now, and expect sleep around ${fmtClock(next.at)}. ${name} woke at ${fmtClock(p.awakeSince)}.`,
    };
  }
  return {
    action: 'set',
    fireAt,
    title: `${name}'s nap sweet spot is starting`,
    body: `${which}: sweet spot ${fmtClock(next.earliest)}–${fmtClock(next.latest)}, best around ${fmtClock(next.at)}. ${name} woke at ${fmtClock(p.awakeSince)}.`,
  };
}

/** How new the data behind a note is: the latest change to any sleep, delete or the profile. */
export function dataBasis(state) {
  let basis = state.profileAt || 0;
  for (const s of state.sleeps) if (s.updatedAt > basis) basis = s.updatedAt;
  for (const at of Object.values(state.tombstones ?? {})) if (at > basis) basis = at;
  return basis;
}

export function urlBase64ToUint8Array(str) {
  const bin = atob(str.replaceAll('-', '+').replaceAll('_', '/'));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** 'ok', or why this phone can't receive pushes: 'ios-install' (needs the Home Screen app), 'ios-old', 'unsupported'. */
export function pushSupport({ win, nav }) {
  if (!win || !nav || !('serviceWorker' in nav)) return 'unsupported';
  const ios = /iPad|iPhone|iPod/.test(nav.userAgent ?? '') || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1);
  const standalone = nav.standalone === true || Boolean(win.matchMedia?.('(display-mode: standalone)')?.matches);
  if (ios && !standalone) return 'ios-install';
  if (!('PushManager' in win) || !('Notification' in win)) return ios ? 'ios-old' : 'unsupported';
  return 'ok';
}

/**
 * The alerts controller. `predict()` returns today's prediction; `env` is { win, nav } (the browser's).
 *
 *   state.phase: 'off'            sync is off, so there's no family to send alerts for
 *                'checking'       asking the database what is set up
 *                'needs-db'       supabase/push.sql hasn't been run
 *                'needs-function' the database is ready, but the napberry-push function has not run yet
 *                'ready'          everything is set up; this phone hasn't turned alerts on
 *                'on'             this phone gets alerts
 */
export function createAlerts({
  store,
  sync,
  predict,
  env = { win: globalThis.window, nav: globalThis.navigator },
  storage = defaultStorage(),
  now = () => Date.now(),
  debounce = 2000,
  readyTimeout = 5000, // how long to wait for the app's service worker before deciding nothing is known yet
}) {
  const { win, nav } = env;
  // Whether this phone was told to get alerts. It lets the app notice when the phone has quietly dropped
  // them (and put them back, or say why) instead of just showing them as off.
  const intended = () => {
    try {
      return JSON.parse(storage?.getItem(INTENT_KEY) ?? 'null')?.on === true;
    } catch {
      return false;
    }
  };
  const remember = (on) => {
    try {
      if (on) storage?.setItem(INTENT_KEY, JSON.stringify({ on: true }));
      else storage?.removeItem(INTENT_KEY);
    } catch {
      /* ignore */
    }
  };
  let state = { phase: 'checking', support: pushSupport(env), permission: win?.Notification?.permission ?? 'default', busy: false, message: '' };
  const listeners = new Set();
  const set = (patch) => {
    state = { ...state, ...patch };
    listeners.forEach((fn) => fn(state));
  };

  let timer = null;
  let last = null; // what was last sent for this data, so an unchanged note isn't sent again
  let blockedUntil = 0; // the database script isn't installed: don't keep asking
  let urlSent = false; // the project address has been given to the database this session
  let started = false;
  let retryTimer = null;

  async function registration() {
    if (!nav?.serviceWorker) return null;
    let timer;
    try {
      const giveUp = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), readyTimeout);
      });
      return await Promise.race([nav.serviceWorker.ready, giveUp]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  const explain = (err) => (err instanceof SyncError ? err.message : err?.message ? `Couldn't do that: ${err.message}` : "Couldn't do that.");

  /** Look at what is set up, and whether this phone already has alerts on. */
  async function refresh() {
    if (!sync.enabled) return set({ phase: 'off', message: '' });
    set({ support: pushSupport(env), permission: win?.Notification?.permission ?? 'default' });
    let key;
    try {
      key = await sync.remote.pushKey();
    } catch (err) {
      if (err instanceof SyncError && err.kind === 'setup') {
        blockedUntil = now() + SETUP_RETRY_MS;
        return set({ phase: 'needs-db', message: '' });
      }
      return set({ message: explain(err) });
    }
    blockedUntil = 0;
    // Tell the database which project this is, so its schedule knows where the sending function lives.
    // (Anything but a supabase.co address is refused, which is fine: those can't use alerts.)
    if (!urlSent) {
      urlSent = true;
      sync.remote.pushSetUrl(sync.family, sync.projectUrl).catch(() => {});
    }
    if (!key) return set({ phase: 'needs-function', message: '' });
    if (state.support !== 'ok') return set({ phase: 'ready', message: '' }); // the card says what this phone needs

    const reg = await registration();
    if (!reg) {
      // The app's background part didn't answer in time. That says nothing about whether alerts are on, so
      // don't show them as off because of it: keep what we last knew and look again shortly.
      if (!retryTimer) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          refresh();
        }, RECHECK_SOON_MS);
        retryTimer.unref?.();
      }
      return set({ phase: intended() ? 'on' : 'ready', message: '' });
    }

    const permission = win.Notification.permission;
    const wantedKey = urlBase64ToUint8Array(key);
    let sub = await reg.pushManager.getSubscription().catch(() => null);
    if (sub && !sameKey(sub, wantedKey)) {
      await sub.unsubscribe().catch(() => {}); // made for an older key, so nothing sent now could reach it
      sub = null;
    }
    if (!sub && intended() && permission === 'granted') {
      // The phone dropped it (iPhones sometimes do) but notifications are still allowed: put it back quietly.
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: wantedKey }).catch(() => null);
    }
    if (sub && permission === 'granted') {
      // The database may have lost this phone (cleaned up, or the project was reset): say hello again.
      await sync.remote.pushSubscribe(sync.family, sub.toJSON()).catch(() => {});
      remember(true);
      set({ phase: 'on', permission, message: '' });
      scheduleSoon();
      return;
    }
    set({
      phase: 'ready',
      permission,
      message: !intended()
        ? ''
        : permission === 'granted'
          ? "Nap alerts stopped on this phone, and Napberry couldn't turn them back on by itself. Tap Turn on to start them again."
          : permission === 'denied'
            ? "Notifications for Napberry are turned off in this phone's Settings, so alerts stopped. Turn them back on there (Settings, then Notifications, then Napberry), then tap Turn on."
            : 'This phone stopped allowing notifications for Napberry, so alerts stopped. Tap Turn on and allow them again.',
    });
  }

  async function enable() {
    if (state.busy) return;
    set({ busy: true, message: '' });
    try {
      // Asking for permission has to happen straight from the tap, before anything else is awaited.
      const permission = await win.Notification.requestPermission();
      if (permission !== 'granted') {
        return set({
          phase: 'ready',
          permission,
          message:
            permission === 'denied'
              ? "Notifications are blocked for Napberry. Turn them on in your phone's Settings, under Notifications, then try again."
              : 'Permission was not given, so nothing was turned on.',
        });
      }
      const key = await sync.remote.pushKey();
      if (!key) return await refresh();
      const reg = await registration();
      if (!reg) throw new Error('The app is not ready for notifications yet. Close it, open it again, and retry.');
      let sub = await reg.pushManager.getSubscription();
      const wanted = urlBase64ToUint8Array(key);
      if (sub && !sameKey(sub, wanted)) {
        await sub.unsubscribe(); // made for an older key
        sub = null;
      }
      sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: wanted });
      await sync.remote.pushSubscribe(sync.family, sub.toJSON());
      remember(true);
      set({ phase: 'on', permission: 'granted', message: '' });
      last = null;
      scheduleSoon();
    } catch (err) {
      set({ message: explain(err) });
    } finally {
      set({ busy: false });
    }
  }

  async function disable() {
    if (state.busy) return;
    set({ busy: true, message: '' });
    try {
      const reg = await registration();
      const sub = reg ? await reg.pushManager.getSubscription() : null;
      if (sub) {
        const { endpoint } = sub;
        await sub.unsubscribe();
        await sync.remote.pushUnsubscribe(sync.family, endpoint).catch(() => {});
      }
      remember(false);
      set({ phase: 'ready', message: '' });
    } catch (err) {
      set({ message: explain(err) });
    } finally {
      set({ busy: false });
    }
  }

  /** A notification right now, to every phone with alerts on, so you can see it works. */
  async function test() {
    if (state.busy) return;
    set({ busy: true, message: '' });
    try {
      const t = now();
      await sync.remote.alertSet(sync.family, 'test', t, 'Napberry test alert', 'If you can read this, nap alerts are working on every phone that has them on.', t);
      set({ message: 'Test sent. It should arrive within a minute.' });
    } catch (err) {
      set({ message: explain(err) });
    } finally {
      set({ busy: false });
    }
  }

  /** Work out the note for the current data and send it if it changed. */
  async function run() {
    if (!sync.enabled || !store.state.baby || now() < blockedUntil) return;
    // Wait until this phone has caught up, so an out-of-date phone never speaks for the family.
    if (store.hasPending() || sync.status.state !== 'ok') return;
    const t = now();
    const plan = planAlert({ prediction: predict(t), baby: store.state.baby, now: t });
    const basis = dataBasis(store.state);
    const signature = JSON.stringify([plan, basis]);
    if (signature === last) return;
    try {
      if (plan.action === 'set') await sync.remote.alertSet(sync.family, 'nap', plan.fireAt, plan.title, plan.body, basis);
      else await sync.remote.alertClear(sync.family, 'nap', basis);
      last = signature;
    } catch (err) {
      if (err instanceof SyncError && err.kind === 'setup') blockedUntil = t + SETUP_RETRY_MS; // alerts aren't installed
    }
  }

  function scheduleSoon() {
    clearTimeout(timer);
    timer = setTimeout(run, debounce);
    timer.unref?.();
  }

  const controller = {
    get state() {
      return state;
    },
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    refresh,
    enable,
    disable,
    test,
    /** Recompute the note now (tests); normally it happens by itself after changes. */
    run,
    scheduleSoon,
    start() {
      if (started) return;
      started = true;
      store.subscribe(() => scheduleSoon());
      let wasEnabled = sync.enabled;
      sync.onChange(() => {
        // Sync was just turned on, joined or left: look at what is set up for this family.
        if (sync.enabled !== wasEnabled) {
          wasEnabled = sync.enabled;
          last = null;
          urlSent = false;
          refresh();
        }
        scheduleSoon();
      });
      const every = setInterval(scheduleSoon, RECHECK_MS);
      every.unref?.();
      refresh();
    },
  };
  return controller;
}
