// Username/password accounts and signed session tokens.
//
// Data lives in CARRIER_DATA_DIR (default /opt/carrier/data). In Docker, mount
// that directory as a volume so accounts survive container upgrades.
//
// Registration is only open while no account exists, and it requires a
// one-time setup code. The code is generated on first start, printed to the
// log and written to <data dir>/setup-code so the installer can show it. Once
// the owner account is created the code is deleted, and everyone must sign in.
// Without the code, anyone on the network could claim a fresh install and get
// access to /run (root on the host).
//
// Admins can create more accounts and put them in groups (see access.js).
// Accounts made before groups existed were all the owner's, so on startup any
// account without groups is put in the Admins group.
//
// Passwords are never stored: on registration they're hashed with scrypt and
// a random salt; on sign-in the entered password is hashed the same way and
// the hashes are compared in constant time.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const express = require('express');

const scrypt = promisify(crypto.scrypt);

// In Docker: /opt/carrier/data (the installer mounts it). Run directly (dev):
// ./data next to this file, so dev never shares prod's accounts or database.
// Carrier used to be called Outpost: an older compose file still mounts the old
// path, so use that rather than start empty in an unmounted folder.
function defaultDataDir() {
    if (!fs.existsSync('/.dockerenv')) return path.join(__dirname, 'data');
    const isOldMount = !fs.existsSync('/opt/carrier/data') && fs.existsSync('/opt/outpost/data');
    return isOldMount ? '/opt/outpost/data' : '/opt/carrier/data';
}
const DATA_DIR = process.env.CARRIER_DATA_DIR || process.env.OUTPOST_DATA_DIR || defaultDataDir();
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SECRET_FILE = path.join(DATA_DIR, 'session-secret');
const SETUP_CODE_FILE = path.join(DATA_DIR, 'setup-code');

// No 0/O or 1/I/L, so the code is easy to read off a terminal and type.
const SETUP_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_FAILED_LOGINS = 10;
const FAILED_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const FAILED_LOGIN_SWEEP_MS = 10 * 60 * 1000;
const MAX_TRACKED_IPS = 10000;

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
console.log(`Auth data directory: ${DATA_DIR}`);

// ---------- storage ----------

function loadSecret() {
    try {
        return fs.readFileSync(SECRET_FILE);
    } catch (err) {
        if (err.code !== 'ENOENT') throw err;
    }
    const secret = crypto.randomBytes(32);
    fs.writeFileSync(SECRET_FILE, secret, { mode: 0o600 });
    return secret;
}

const SECRET = loadSecret();

function loadUsers() {
    try {
        return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    } catch (err) {
        if (err.code === 'ENOENT') return [];
        throw err;
    }
}

function saveUsers(users) {
    fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), { mode: 0o600 });
}

const ADMIN_GROUP = 'admins';

// Accounts from before groups existed: the owner's, so they become admins.
function migrateUsers() {
    const users = loadUsers();
    let changed = false;
    for (const user of users) {
        if (!Array.isArray(user.groups)) {
            user.groups = [ADMIN_GROUP];
            changed = true;
            console.log(`Added '${user.username}' to the Admins group`);
        }
    }
    if (changed) saveUsers(users);
}

migrateUsers();

const findUser = (users, username) =>
    users.find(u => u.username.toLowerCase() === String(username || '').toLowerCase());

// ---------- one-time setup code ----------

function generateSetupCode() {
    let code = '';
    for (let i = 0; i < 12; i++) {
        code += SETUP_CODE_ALPHABET[crypto.randomInt(SETUP_CODE_ALPHABET.length)];
    }
    return code.match(/.{4}/g).join('-'); // e.g. ABCD-EFGH-JKMN
}

// Ignore case, spaces and dashes so the user can type it however they like.
function normalizeSetupCode(code) {
    return String(code || '').toUpperCase().replace(/[\s-]/g, '');
}

function readSetupCode() {
    try {
        return fs.readFileSync(SETUP_CODE_FILE, 'utf8').trim();
    } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw err;
    }
}

function deleteSetupCode() {
    fs.rmSync(SETUP_CODE_FILE, { force: true });
}

// On startup: make sure a code exists while setup is pending, and that no
// stale code is left lying around once an account exists.
function initSetupCode() {
    if (loadUsers().length > 0) {
        deleteSetupCode();
        return;
    }
    let code = readSetupCode();
    if (!code) {
        code = generateSetupCode();
        fs.writeFileSync(SETUP_CODE_FILE, `${code}\n`, { mode: 0o600 });
    }
    console.log('==================================================');
    console.log(` Carrier setup code: ${code}`);
    console.log(' Enter it in the browser to create your account.');
    console.log('==================================================');
}

function setupCodeMatches(entered) {
    const stored = readSetupCode();
    if (!stored) return false;
    const expected = Buffer.from(normalizeSetupCode(stored));
    const actual = Buffer.from(normalizeSetupCode(entered));
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

// ---------- passwords ----------

async function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const hash = await scrypt(password, salt, 64);
    return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

async function verifyPassword(password, stored) {
    const [scheme, saltHex, hashHex] = String(stored).split('$');
    if (scheme !== 'scrypt' || !saltHex || !hashHex) return false;
    const expected = Buffer.from(hashHex, 'hex');
    const actual = await scrypt(password, Buffer.from(saltHex, 'hex'), expected.length);
    return crypto.timingSafeEqual(expected, actual);
}

// Used when the username doesn't exist, so a failed login takes the same time
// either way and doesn't reveal which usernames are valid.
const DUMMY_HASH_PROMISE = hashPassword(crypto.randomBytes(16).toString('hex'));

// ---------- tokens ----------

function sign(data) {
    return crypto.createHmac('sha256', SECRET).update(data).digest('base64url');
}

function createToken(username) {
    const payload = Buffer.from(JSON.stringify({
        sub: username,
        iat: Date.now(),
        exp: Date.now() + TOKEN_TTL_MS,
    })).toString('base64url');
    return `${payload}.${sign(payload)}`;
}

function verifyToken(token) {
    const [payload, signature, extra] = String(token).split('.');
    if (!payload || !signature || extra !== undefined) return null;

    const expected = Buffer.from(sign(payload));
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;

    let claims;
    try {
        claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
        return null;
    }
    if (typeof claims.exp !== 'number' || claims.exp < Date.now()) return null;

    // Token is only valid while the account still exists, and only if it was
    // issued after the password was last reset (a reset signs everyone out).
    const user = loadUsers().find(u => u.username === claims.sub);
    if (!user) return null;
    if (user.sessionsValidAfter && !(claims.iat >= user.sessionsValidAfter)) return null;
    return { username: user.username, groups: Array.isArray(user.groups) ? user.groups : [], onboardedAt: user.onboardedAt };
}

// Ends every session of an account: tokens issued before now stop working
// (verifyToken compares their iat with sessionsValidAfter, both in ms).
// -> false if there's no such account.
function revokeSessions(username) {
    const users = loadUsers();
    const user = users.find(u => u.username === username);
    if (!user) return false;
    user.sessionsValidAfter = Date.now();
    saveUsers(users);
    return true;
}

// Marks the account as having seen (or skipped) the first-sign-in tour, so it
// isn't shown again on any device. -> false if there's no such account.
function markOnboarded(username) {
    const users = loadUsers();
    const user = users.find(u => u.username === username);
    if (!user) return false;
    if (!user.onboardedAt) user.onboardedAt = new Date().toISOString();
    saveUsers(users);
    return true;
}

// ---------- validation / rate limiting ----------

const USERNAME_RE = /^[A-Za-z0-9_.-]{3,32}$/;

function validateCredentials(username, password) {
    if (typeof username !== 'string' || !USERNAME_RE.test(username)) {
        return 'Username must be 3-32 characters: letters, numbers, "_", "." or "-".';
    }
    if (typeof password !== 'string' || password.length < 8 || password.length > 256) {
        return 'Password must be at least 8 characters.';
    }
    return null;
}

const failedLogins = new Map(); // ip -> { count, resetAt }

function isRateLimited(ip) {
    const entry = failedLogins.get(ip);
    if (!entry) return false;
    if (entry.resetAt < Date.now()) {
        failedLogins.delete(ip);
        return false;
    }
    return entry.count >= MAX_FAILED_LOGINS;
}

function recordFailedLogin(ip) {
    const now = Date.now();
    const entry = failedLogins.get(ip);
    if (!entry || entry.resetAt < now) {
        // A new address: keep the table under MAX_TRACKED_IPS, dropping expired
        // entries first, then the oldest ones (a Map keeps insertion order).
        if (!entry && failedLogins.size >= MAX_TRACKED_IPS) sweepFailedLogins();
        for (const oldest of failedLogins.keys()) {
            if (failedLogins.size < MAX_TRACKED_IPS) break;
            failedLogins.delete(oldest);
        }
        failedLogins.delete(ip);
        failedLogins.set(ip, { count: 1, resetAt: now + FAILED_LOGIN_WINDOW_MS });
    } else {
        entry.count += 1;
    }
}

// Expired entries are otherwise only dropped when that address tries again.
function sweepFailedLogins() {
    const now = Date.now();
    for (const [ip, entry] of failedLogins) {
        if (entry.resetAt < now) failedLogins.delete(ip);
    }
}

setInterval(sweepFailedLogins, FAILED_LOGIN_SWEEP_MS).unref();

// ---------- middleware ----------

function requireAuth(req, res, next) {
    const header = req.get('Authorization') || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    const user = token && verifyToken(token);
    if (!user) {
        return res.status(401).json({ error: 'Sign in required' });
    }
    req.user = user;
    next();
}

// ---------- routes ----------

initSetupCode();

const router = express.Router();

router.get('/status', (req, res) => {
    res.json({ setupRequired: loadUsers().length === 0 });
});

router.post('/register', async (req, res) => {
    if (loadUsers().length > 0) {
        return res.status(403).json({ error: 'An account already exists. Sign in instead.' });
    }

    // Wrong setup codes count toward the same lockout as wrong passwords, so
    // the code can't be guessed by brute force.
    const ip = req.ip; // real client IP when behind the nginx proxy (see TRUST_PROXY)
    if (isRateLimited(ip)) {
        return res.status(429).json({ error: 'Too many failed attempts. Try again in a few minutes.' });
    }

    const { username, password, setupCode } = req.body || {};
    if (!setupCodeMatches(setupCode)) {
        recordFailedLogin(ip);
        console.warn(`Wrong setup code entered from ${ip}`);
        return res.status(403).json({ error: 'Incorrect setup code.' });
    }

    const problem = validateCredentials(username, password);
    if (problem) return res.status(400).json({ error: problem });

    // Only the salted scrypt hash is stored, never the password itself.
    const passwordHash = await hashPassword(password);

    // Re-check after the async hash in case two registrations raced.
    const users = loadUsers();
    if (users.length > 0) {
        return res.status(403).json({ error: 'An account already exists. Sign in instead.' });
    }
    // The first account owns this install, so it's an admin. sessionsValidAfter:
    // tokens from any earlier account with this name don't work for this one.
    users.push({ username, passwordHash, groups: [ADMIN_GROUP], createdAt: new Date().toISOString(), sessionsValidAfter: Date.now() });
    saveUsers(users);
    deleteSetupCode(); // one-time: it can never be used again

    failedLogins.delete(ip);
    console.log(`Created account '${username}'`);
    res.status(201).json({ token: createToken(username), username });
});

router.post('/login', async (req, res) => {
    const ip = req.ip; // real client IP when behind the nginx proxy (see TRUST_PROXY)
    if (isRateLimited(ip)) {
        return res.status(429).json({ error: 'Too many failed sign-in attempts. Try again in a few minutes.' });
    }

    const { username, password } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string' || password.length > 256) {
        return res.status(400).json({ error: 'Username and password are required.' });
    }

    // Hash the entered password with the account's salt and compare hashes.
    // Usernames are matched without case, so "Mason" can sign in as "mason".
    const user = findUser(loadUsers(), username);
    const ok = await verifyPassword(password, user ? user.passwordHash : await DUMMY_HASH_PROMISE);

    if (!user || !ok) {
        recordFailedLogin(ip);
        console.warn(`Failed sign-in for '${username}' from ${ip}`);
        return res.status(401).json({ error: 'Incorrect username or password.' });
    }

    failedLogins.delete(ip);
    res.json({ token: createToken(user.username), username: user.username });
});

// Who's signed in, their groups and the features they can use.
router.get('/me', requireAuth, (req, res) => {
    res.json(require('./access').describeUser(req.user));
});

// The first-sign-in tour was finished or skipped.
router.post('/onboarded', requireAuth, (req, res) => {
    if (!markOnboarded(req.user.username)) return res.status(404).json({ error: 'No such account.' });
    res.json({ ok: true });
});

// Signs the account out everywhere: every token issued so far stops working,
// this one included (see revokeSessions).
router.post('/logout-all', requireAuth, (req, res) => {
    if (!revokeSessions(req.user.username)) return res.status(404).json({ error: 'No such account.' });
    console.log(`${req.user.username} signed out everywhere`);
    res.json({ ok: true });
});

module.exports = {
    router,
    requireAuth,
    verifyToken,
    DATA_DIR,
    ADMIN_GROUP,
    loadUsers,
    saveUsers,
    findUser,
    hashPassword,
    validateCredentials,
    createToken,
    revokeSessions,
    // For tests.
    failedLogins,
    recordFailedLogin,
    sweepFailedLogins,
    MAX_TRACKED_IPS,
};
