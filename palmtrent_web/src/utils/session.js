// Web sign-in sessions end after a period without use, so a dashboard left
// signed in on a shared or lost computer asks for the password again.
//
// "Use" means the person doing something on the page (clicking, typing,
// scrolling). Background polling by a dashboard does not count, otherwise an
// open tab would keep the session alive for ever. The last-use time is kept in
// localStorage, so every open tab shares it and a tab reopened a day later is
// checked before anything is shown.

const TOKEN_KEY = 'palmtrent_token';
const USER_KEY = 'palmtrent_user';
const LAST_ACTIVE_KEY = 'palmtrent_last_active';

const HOUR = 60 * 60 * 1000;

// Staff accounts can change money, users and settings, so they time out sooner.
const STAFF_IDLE_LIMIT_MS = 4 * HOUR;
const DEFAULT_IDLE_LIMIT_MS = 24 * HOUR;

// Writing the timestamp on every mouse move is wasteful; once a minute is enough.
const ACTIVITY_WRITE_INTERVAL_MS = 60 * 1000;
const CHECK_INTERVAL_MS = 60 * 1000;

export const SESSION_EXPIRED_PATH = '/?login=1&expired=1';

const readUser = () => {
  try {
    return JSON.parse(localStorage.getItem(USER_KEY) || 'null');
  } catch {
    return null;
  }
};

const isStaff = (user) => {
  if (!user) return false;
  const roles = new Set([user.userType, ...(user.roles || [])]);
  return roles.has('admin') || roles.has('clerk') || ['main_admin', 'admin', 'clerk'].includes(user.platformRole);
};

export const getIdleLimitMs = (user = readUser()) => (isStaff(user) ? STAFF_IDLE_LIMIT_MS : DEFAULT_IDLE_LIMIT_MS);

// Seconds-since-epoch expiry from the JWT payload, or null if it can't be read.
const tokenExpiryMs = (token) => {
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    const json = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    return Number.isFinite(json.exp) ? json.exp * 1000 : null;
  } catch {
    return null;
  }
};

export const markActive = (force = false) => {
  if (!localStorage.getItem(TOKEN_KEY)) return;
  const now = Date.now();
  const last = Number(localStorage.getItem(LAST_ACTIVE_KEY)) || 0;
  if (force || now - last >= ACTIVITY_WRITE_INTERVAL_MS) {
    localStorage.setItem(LAST_ACTIVE_KEY, String(now));
  }
};

// True when there is a stored session that must not be used any more: idle
// too long, no recorded activity (sessions from before this check existed),
// or the token itself has expired.
export const isSessionStale = () => {
  const token = localStorage.getItem(TOKEN_KEY);
  if (!token) return false;
  const now = Date.now();
  const expiry = tokenExpiryMs(token);
  if (expiry && expiry <= now) return true;
  const last = Number(localStorage.getItem(LAST_ACTIVE_KEY));
  if (!last) return true;
  return now - last > getIdleLimitMs();
};

export const clearSession = () => {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
  localStorage.removeItem(LAST_ACTIVE_KEY);
  sessionStorage.removeItem('palmtrent_pending_payment_reference');
  sessionStorage.removeItem('palmtrent_pending_booking_reference');
  sessionStorage.removeItem('palmtrent_pending_payment_context');
  sessionStorage.removeItem('palmtrent_pending_subscription_name');
};

// Clears a stale session. Returns true if it did, so callers can redirect.
export const expireSessionIfIdle = () => {
  if (!isSessionStale()) return false;
  clearSession();
  return true;
};

const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'scroll', 'touchstart', 'mousemove'];

// Watches an open tab: records activity and signs out once the idle limit
// passes. Returns a cleanup function.
export const startIdleWatcher = () => {
  const onActivity = () => {
    if (expireSessionIfIdle()) {
      window.location.href = SESSION_EXPIRED_PATH;
      return;
    }
    markActive();
  };

  const check = () => {
    if (expireSessionIfIdle()) window.location.href = SESSION_EXPIRED_PATH;
  };

  const onVisible = () => {
    if (document.visibilityState === 'visible') check();
  };

  // Another tab signing out (or in) changes the stored token.
  const onStorage = (event) => {
    if (event.key === TOKEN_KEY && !event.newValue && /^\/(admin|shipper|corp|fleet|courier)/.test(window.location.pathname)) {
      window.location.href = '/?login=1';
    }
  };

  ACTIVITY_EVENTS.forEach((name) => window.addEventListener(name, onActivity, { passive: true }));
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('storage', onStorage);
  const timer = window.setInterval(check, CHECK_INTERVAL_MS);

  return () => {
    ACTIVITY_EVENTS.forEach((name) => window.removeEventListener(name, onActivity));
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('storage', onStorage);
    window.clearInterval(timer);
  };
};
