// Emergency ("break-glass") super user.
//
// An administrator account that lives only in the server environment, never in
// the database. It exists so the team can still get into the admin portal when
// every database admin is locked out, suspended, deleted or forgotten.
//
// Configure on the backend host (Render) only, never in the web app's
// environment (Vercel): anything given to the web build is visible to every
// visitor.
//
//   SUPERUSER_EMAIL          sign-in email (use one that is not a real account)
//   SUPERUSER_PASSWORD_HASH  bcrypt hash of the password (preferred), or
//   SUPERUSER_PASSWORD       the password itself, at least 16 characters
//   SUPERUSER_NAME           optional display name
//
// Leave SUPERUSER_EMAIL unset and the account does not exist. Changing the
// password or email, or removing them, ends every super user session at once.
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

// Fixed id so audit entries and created records point at the same actor. No
// real user can have it: MongoDB ids start with a timestamp, and this one would
// be the year 2106.
const SUPERUSER_ID = 'fffffffffffffffffffffff0';
const MIN_PASSWORD_LENGTH = 16;
const SESSION_LIFETIME = '8h';

// Failed attempts are counted in memory (there is no database record to hold
// them). Ten failures lock the account for 15 minutes on this server.
const MAX_FAILED_ATTEMPTS = 10;
const LOCK_MS = 15 * 60 * 1000;
const failures = { count: 0, lockedUntil: 0 };

const normaliseEmail = (value) => String(value || '').trim().toLowerCase();

const getConfig = () => {
  const email = normaliseEmail(process.env.SUPERUSER_EMAIL);
  const passwordHash = String(process.env.SUPERUSER_PASSWORD_HASH || '').trim();
  const password = String(process.env.SUPERUSER_PASSWORD || '');
  if (!email) return null;
  if (passwordHash) return { email, passwordHash, name: process.env.SUPERUSER_NAME };
  if (password.length >= MIN_PASSWORD_LENGTH) return { email, password, name: process.env.SUPERUSER_NAME };
  return null;
};

const isSuperUserEnabled = () => Boolean(getConfig());

// Short fingerprint of the configured credentials, carried in the token, so a
// change to them invalidates sessions that were issued before it.
const credentialFingerprint = (config = getConfig()) => {
  if (!config) return null;
  return crypto
    .createHmac('sha256', process.env.JWT_SECRET || 'palmtrent')
    .update(`${config.email}\n${config.passwordHash || config.password}`)
    .digest('hex')
    .slice(0, 24);
};

const timingSafeEqualText = (a, b) => {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) {
    crypto.timingSafeEqual(left, left); // keep the timing similar
    return false;
  }
  return crypto.timingSafeEqual(left, right);
};

const isSuperUserEmail = (email) => {
  const config = getConfig();
  return Boolean(config && normaliseEmail(email) === config.email);
};

const getLockMinutes = () => {
  const remaining = failures.lockedUntil - Date.now();
  return remaining > 0 ? Math.max(1, Math.ceil(remaining / 60000)) : 0;
};

// Returns { ok: true } | { ok: false, locked: minutes } | { ok: false }.
const verifySuperUserPassword = async (password) => {
  const config = getConfig();
  if (!config || typeof password !== 'string' || !password) return { ok: false };

  const locked = getLockMinutes();
  if (locked) return { ok: false, locked };

  const ok = config.passwordHash
    ? await bcrypt.compare(password, config.passwordHash).catch(() => false)
    : timingSafeEqualText(password, config.password);

  if (ok) {
    failures.count = 0;
    failures.lockedUntil = 0;
    return { ok: true };
  }

  failures.count += 1;
  if (failures.count >= MAX_FAILED_ATTEMPTS) {
    failures.count = 0;
    failures.lockedUntil = Date.now() + LOCK_MS;
  }
  return { ok: false };
};

// A User document that is never saved. It behaves like a main admin everywhere
// access is checked. Writes to it are no-ops so nothing creates a database row
// for it by accident.
const buildSuperUser = () => {
  const config = getConfig();
  if (!config) return null;
  const User = require('../models/User');
  const user = new User({
    _id: SUPERUSER_ID,
    fullName: config.name || 'Palmtrent Super User',
    email: config.email,
    userType: 'admin',
    platformRole: 'main_admin',
    roles: ['admin'],
    status: 'active',
    isVerified: true,
    isEmailVerified: true,
    isPhoneVerified: true,
    mustChangePassword: false
  });
  user.isSuperUser = true;
  user.save = async () => user;
  user.updateOne = async () => ({ acknowledged: true, modifiedCount: 0 });
  user.deleteOne = async () => ({ acknowledged: true, deletedCount: 0 });
  user.toJSON = function toJSON() {
    const json = Object.getPrototypeOf(this).toJSON.call(this);
    delete json.password;
    return { ...json, isSuperUser: true };
  };
  return user;
};

const generateSuperUserToken = () => {
  const jwt = require('jsonwebtoken');
  return jwt.sign(
    { id: SUPERUSER_ID, su: credentialFingerprint() },
    process.env.JWT_SECRET,
    { expiresIn: SESSION_LIFETIME }
  );
};

// For a decoded token: true when it is a super user token that is still valid
// against the current environment.
const isValidSuperUserToken = (decoded) => {
  if (!decoded || String(decoded.id) !== SUPERUSER_ID || !decoded.su) return false;
  const fingerprint = credentialFingerprint();
  return Boolean(fingerprint) && timingSafeEqualText(decoded.su, fingerprint);
};

const isSuperUserId = (id) => String(id || '') === SUPERUSER_ID;

module.exports = {
  SUPERUSER_ID,
  MIN_PASSWORD_LENGTH,
  isSuperUserEnabled,
  isSuperUserEmail,
  isSuperUserId,
  verifySuperUserPassword,
  buildSuperUser,
  generateSuperUserToken,
  isValidSuperUserToken,
  // For tests.
  _resetFailures: () => { failures.count = 0; failures.lockedUntil = 0; }
};
