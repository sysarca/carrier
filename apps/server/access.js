// Groups and what they're allowed to do.
//
// Every account belongs to zero or more groups. A group has a list of
// features (FEATURES below); a user can use a feature if any of their groups
// has it. The built-in Admins group always has every feature, and only admins
// can manage accounts and groups or run raw shell commands (/run).
//
// Each group also says which saved servers its members can use (`servers`):
// 'all', which includes servers added later, or a list of server keys (a
// saved server's id, or its IP for old entries without one). Groups from
// before this setting existed have every server. Admins always do.
//
// Groups live in <data dir>/groups.json next to users.json. Permissions are
// worked out on every request, so changes apply right away.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const express = require('express');
const auth = require('./auth');

const GROUPS_FILE = path.join(auth.DATA_DIR, 'groups.json');
const ADMIN_GROUP = auth.ADMIN_GROUP;

// What can be switched on per group. Keys are used by actions.js and the
// frontend; labels and descriptions are shown on the Settings page.
const FEATURES = [
    { key: 'dashboard', label: 'Server stats', description: 'See CPU, memory, disk and container stats on Home.' },
    { key: 'discover', label: 'Discover devices', description: 'Scan the network for devices. Saving the ones it finds needs Manage servers.' },
    { key: 'wake', label: 'Wake devices', description: 'Send Wake-on-LAN packets and see which devices are online.' },
    { key: 'wol', label: 'Set up Wake-on-LAN', description: 'Log in to devices over SSH to check or turn on Wake-on-LAN.' },
    { key: 'servers', label: 'Manage servers', description: 'Add, edit, remove and ping saved servers.' },
    { key: 'ssh', label: 'SSH to servers', description: 'Test SSH logins to saved servers, and open live SSH sessions to them in the terminal.' },
    { key: 'scripts', label: 'Run scripts', description: 'Run saved scripts on saved servers (with their own SSH login).' },
    { key: 'scriptsEdit', label: 'Write scripts', description: 'Write, save, change and delete scripts, and run unsaved ones.' },
    { key: 'files', label: 'Browse files', description: 'Browse, view and download files on saved servers (with their own SSH login).' },
    { key: 'filesWrite', label: 'Upload, copy, move and delete files', description: 'Upload files to saved servers, and copy, move and delete files and folders on and between them. Needs Browse files too.' },
    // Hidden until the Mount NAS tool is ready: not offered on the Groups page.
    { key: 'mount', label: 'Mount NAS', description: 'Use the Mount NAS tool.', hidden: true },
    { key: 'updates', label: 'Install updates', description: 'Install new versions of Carrier.' },
];
const FEATURE_KEYS = FEATURES.map(f => f.key);

const DEFAULT_GROUPS = [
    { id: ADMIN_GROUP, name: 'Admins', permissions: FEATURE_KEYS },
    { id: 'users', name: 'Users', permissions: ['dashboard', 'wake'] },
];

// ---------- storage ----------

function saveGroups(groups) {
    fs.writeFileSync(GROUPS_FILE, JSON.stringify(groups, null, 2), { mode: 0o600 });
}

function loadGroups() {
    let groups;
    try {
        groups = JSON.parse(fs.readFileSync(GROUPS_FILE, 'utf8'));
    } catch (err) {
        if (err.code !== 'ENOENT') throw err;
        groups = DEFAULT_GROUPS.map(g => ({ ...g, createdAt: new Date().toISOString() }));
        saveGroups(groups);
    }
    // Admins always exists and always has everything.
    let admins = groups.find(g => g.id === ADMIN_GROUP);
    if (!admins) {
        admins = { ...DEFAULT_GROUPS[0], createdAt: new Date().toISOString() };
        groups.unshift(admins);
        saveGroups(groups);
    }
    admins.permissions = FEATURE_KEYS;
    return groups;
}

loadGroups(); // create the defaults on first start

// ---------- checks ----------

const isAdmin = (user) => Array.isArray(user?.groups) && user.groups.includes(ADMIN_GROUP);

function permissionsFor(user) {
    if (isAdmin(user)) return [...FEATURE_KEYS];
    const mine = new Set(user?.groups || []);
    const allowed = new Set();
    for (const group of loadGroups()) {
        if (!mine.has(group.id)) continue;
        for (const key of group.permissions || []) {
            if (FEATURE_KEYS.includes(key)) allowed.add(key);
        }
    }
    return FEATURE_KEYS.filter(key => allowed.has(key));
}

// `features`: any one of them is enough. null/empty: any signed-in user.
function can(user, features) {
    if (!features || features.length === 0) return true;
    const mine = permissionsFor(user);
    return features.some(f => mine.includes(f));
}

function describeUser(user) {
    const groups = loadGroups();
    return {
        username: user.username,
        isAdmin: isAdmin(user),
        groups: (user.groups || []).map(id => groups.find(g => g.id === id)?.name).filter(Boolean),
        permissions: permissionsFor(user),
        allServers: !serverScope(user),
        // false until the first-sign-in tour is finished or skipped (auth.js).
        onboarded: !!user.onboardedAt,
    };
}

// Middleware: needs one of `features` (after requireAuth).
function requirePermission(...features) {
    return (req, res, next) => {
        if (can(req.user, features)) return next();
        res.status(403).json({ error: "Your account doesn't have access to this. Ask an admin." });
    };
}

function requireAdmin(req, res, next) {
    if (isAdmin(req.user)) return next();
    res.status(403).json({ error: 'Only admins can do this.' });
}

// ---------- servers ----------

// The saved servers ("components" in the store). index.js plugs this in.
let readComponents = () => [];
function useComponents(read) {
    readComponents = read;
}

const serverKey = (component) => String(component?.id ?? component?.ipAddress ?? '');
const cleanIp = (value) => String(value ?? '').trim();
const cleanMac = (value) => String(value ?? '').replace(/[^0-9a-f]/gi, '').toLowerCase();

// null: every server. Otherwise the Set of server keys the user can use.
function serverScope(user) {
    if (isAdmin(user)) return null;
    const mine = new Set(user?.groups || []);
    const keys = new Set();
    for (const group of loadGroups()) {
        if (!mine.has(group.id)) continue;
        const servers = group.servers ?? 'all';
        if (servers === 'all') return null;
        for (const key of servers) keys.add(key);
    }
    return keys;
}

function visibleComponents(user, components = readComponents()) {
    const list = Array.isArray(components) ? components : [];
    const scope = serverScope(user);
    return scope ? list.filter(c => scope.has(serverKey(c))) : list;
}

// The first IP or MAC in `targets` ({ ips, macs }) the user can't use, or null.
// Users with every server can reach any address, saved or not; everyone
// else only the addresses of the saved servers they've been given.
function deniedTarget(user, targets) {
    if (!targets || !serverScope(user)) return null;
    const mine = visibleComponents(user);
    const ips = new Set(mine.map(c => cleanIp(c.ipAddress)));
    const macs = new Set(mine.map(c => cleanMac(c.macAddress)).filter(Boolean));
    for (const ip of targets.ips || []) {
        if (!ips.has(cleanIp(ip))) return cleanIp(ip) || 'that server';
    }
    for (const mac of targets.macs || []) {
        if (!macs.has(cleanMac(mac))) return String(mac ?? '') || 'that device';
    }
    return null;
}

const noServerAccess = (target) => `Your account doesn't have access to ${target}. Ask an admin.`;

// Middleware for SSH requests with the server in req.body.ipAddress.
function requireServer(req, res, next) {
    const denied = deniedTarget(req.user, { ips: [req.body?.ipAddress] });
    if (!denied) return next();
    res.status(403).json({ error: noServerAccess(denied) });
}

// The fields of a saved server that Wake-on-LAN (the Wake devices and Set up
// Wake-on-LAN features) writes: the MAC it wakes, the result of the last
// Wake-on-LAN check, and the SSH username that check logged in with (only
// used to fill in the login form next time).
const WOL_FIELDS = ['macAddress', 'wol', 'sshUser'];

// Saving the whole server list ("components"). Without Manage servers, see
// mergeLimitedComponents. With it, as someone who can only see some servers:
// the servers they can't see are kept as they are. They can change and remove
// their own servers, but not add new ones or change an address (that would
// let them reach a server they weren't given). -> { components } | { error }
function mergeComponents(user, submitted) {
    const current = Array.isArray(readComponents()) ? readComponents() : [];
    if (!can(user, ['servers'])) return mergeLimitedComponents(user, current, submitted);
    if (!serverScope(user)) return { components: submitted };
    if (!Array.isArray(submitted)) return { error: 'The server list must be a list.' };

    const visible = new Map(visibleComponents(user, current).map(c => [serverKey(c), c]));
    const hiddenMacs = new Set(current.filter(c => !visible.has(serverKey(c))).map(c => cleanMac(c.macAddress)).filter(Boolean));
    const seen = new Set();
    for (const component of submitted) {
        const key = serverKey(component);
        const before = visible.get(key);
        if (!before || seen.has(key)) {
            return { error: "Your account can only use some servers, so an admin has to add new ones." };
        }
        seen.add(key);
        if (cleanIp(component.ipAddress) !== cleanIp(before.ipAddress)) {
            return { error: "Your account can only use some servers, so it can't change a server's address." };
        }
        const mac = cleanMac(component.macAddress);
        if (mac && mac !== cleanMac(before.macAddress) && hiddenMacs.has(mac)) {
            return { error: 'That MAC address belongs to a server your account has no access to.' };
        }
    }

    // Hidden servers keep their places; the user's take the rest in their order.
    const mine = [...submitted];
    const components = current
        .map(c => visible.has(serverKey(c)) ? mine.shift() : c)
        .filter(Boolean);
    return { components: [...components, ...mine] };
}

// Saving the server list without Manage servers. Starts from the saved list
// and copies across only what the user's features allow, matched by server key:
// Wake devices / Set up Wake-on-LAN may change the WOL_FIELDS of servers they
// can see. Anything else (adding or removing a server, changing its address,
// name or category) is refused rather than ignored. Adding needs Manage servers
// even for devices found by Discover: otherwise a look-alike entry ("NAS (new)"
// at someone's own machine) could collect an admin's password.
// -> { components } | { error }
function mergeLimitedComponents(user, current, submitted) {
    if (!Array.isArray(submitted)) return { error: 'The server list must be a list.' };
    const wolFields = can(user, ['wake', 'wol']) ? WOL_FIELDS : [];

    const visible = new Map(visibleComponents(user, current).map(c => [serverKey(c), c]));
    const hiddenMacs = new Set(current.filter(c => !visible.has(serverKey(c))).map(c => cleanMac(c.macAddress)).filter(Boolean));
    const updated = new Map();
    const seen = new Set();

    for (const component of submitted) {
        if (!component || typeof component !== 'object' || Array.isArray(component)) {
            return { error: 'Every server in the list must be an object.' };
        }
        const key = serverKey(component);
        if (seen.has(key)) return { error: 'The same server is in the list twice.' };
        seen.add(key);

        const before = visible.get(key);
        if (!before) return { error: "Your account can't add servers. Ask an admin." };

        const fields = new Set([...Object.keys(before), ...Object.keys(component)]);
        for (const field of fields) {
            if (wolFields.includes(field)) continue;
            if (!isDeepStrictEqual(component[field], before[field])) {
                return {
                    error: wolFields.length
                        ? "Your account can only change a server's MAC address and Wake-on-LAN details."
                        : "Your account can't change saved servers. Ask an admin.",
                };
            }
        }
        const mac = cleanMac(component.macAddress);
        if (mac && mac !== cleanMac(before.macAddress) && hiddenMacs.has(mac)) {
            return { error: 'That MAC address belongs to a server your account has no access to.' };
        }

        const next = { ...before };
        for (const field of wolFields) {
            if (field in component) next[field] = component[field];
            else delete next[field];
        }
        updated.set(key, next);
    }

    if ([...visible.keys()].some(key => !seen.has(key))) {
        return { error: "Your account can't remove servers. Ask an admin." };
    }

    return { components: current.map(c => updated.get(serverKey(c)) || c) };
}

// ---------- admin API (/admin, admins only) ----------

const router = express.Router();
router.use(requireAdmin);

const adminCount = (users) => users.filter(u => (u.groups || []).includes(ADMIN_GROUP)).length;

function cleanGroupIds(ids) {
    if (!Array.isArray(ids)) return { error: 'groups must be a list' };
    const known = new Set(loadGroups().map(g => g.id));
    const unknown = ids.filter(id => !known.has(id));
    if (unknown.length) return { error: `Unknown group: ${unknown.join(', ')}` };
    return { groups: [...new Set(ids)] };
}

function publicUser(user) {
    return {
        username: user.username,
        groups: user.groups || [],
        isAdmin: (user.groups || []).includes(ADMIN_GROUP),
        createdAt: user.createdAt || null,
        passwordChangedAt: user.passwordChangedAt || null,
    };
}

router.get('/users', (req, res) => {
    res.json(auth.loadUsers().map(publicUser));
});

router.post('/users', async (req, res) => {
    const { username, password } = req.body || {};
    const problem = auth.validateCredentials(username, password);
    if (problem) return res.status(400).json({ error: problem });

    const cleaned = cleanGroupIds(req.body?.groups ?? []);
    if (cleaned.error) return res.status(400).json({ error: cleaned.error });

    const passwordHash = await auth.hashPassword(password);

    // Checked after the async hash so two requests can't create the same name.
    const users = auth.loadUsers();
    if (auth.findUser(users, username)) {
        return res.status(409).json({ error: `There's already an account called ${username}.` });
    }
    // sessionsValidAfter: tokens from a deleted account with the same name
    // don't work for this one.
    const user = { username, passwordHash, groups: cleaned.groups, createdAt: new Date().toISOString(), createdBy: req.user.username, sessionsValidAfter: Date.now() };
    users.push(user);
    auth.saveUsers(users);
    console.log(`${req.user.username} created account '${username}'`);
    res.status(201).json(publicUser(user));
});

// { password?, groups? }. A new password signs the account out everywhere.
router.patch('/users/:username', async (req, res) => {
    const { password, groups } = req.body || {};

    let passwordHash = null;
    if (password !== undefined) {
        if (typeof password !== 'string' || password.length < 8 || password.length > 256) {
            return res.status(400).json({ error: 'Password must be at least 8 characters.' });
        }
        passwordHash = await auth.hashPassword(password);
    }

    let cleaned = null;
    if (groups !== undefined) {
        cleaned = cleanGroupIds(groups);
        if (cleaned.error) return res.status(400).json({ error: cleaned.error });
    }

    const users = auth.loadUsers();
    const user = auth.findUser(users, req.params.username);
    if (!user) return res.status(404).json({ error: 'No such account.' });

    if (cleaned) {
        const wasAdmin = (user.groups || []).includes(ADMIN_GROUP);
        if (wasAdmin && !cleaned.groups.includes(ADMIN_GROUP) && adminCount(users) <= 1) {
            return res.status(400).json({ error: 'Carrier needs at least one admin. Make someone else an admin first.' });
        }
        user.groups = cleaned.groups;
    }

    let token;
    if (passwordHash) {
        user.passwordHash = passwordHash;
        user.passwordChangedAt = new Date().toISOString();
        user.sessionsValidAfter = Date.now();
        // Changing your own password would sign you out too, so hand back a new session.
        if (user.username === req.user.username) token = auth.createToken(user.username);
    }

    auth.saveUsers(users);
    console.log(`${req.user.username} updated account '${user.username}'${passwordHash ? ' (new password)' : ''}`);
    res.json({ ...publicUser(user), ...(token ? { token } : {}) });
});

// Signs the account out everywhere, without changing its password.
router.post('/users/:username/revoke-sessions', (req, res) => {
    const user = auth.findUser(auth.loadUsers(), req.params.username);
    if (!user) return res.status(404).json({ error: 'No such account.' });
    auth.revokeSessions(user.username);
    console.log(`${req.user.username} signed '${user.username}' out everywhere`);
    res.json(publicUser(user));
});

router.delete('/users/:username', (req, res) => {
    const users = auth.loadUsers();
    const user = auth.findUser(users, req.params.username);
    if (!user) return res.status(404).json({ error: 'No such account.' });
    if (user.username === req.user.username) {
        return res.status(400).json({ error: "You can't delete your own account." });
    }
    if ((user.groups || []).includes(ADMIN_GROUP) && adminCount(users) <= 1) {
        return res.status(400).json({ error: 'Carrier needs at least one admin.' });
    }
    auth.saveUsers(users.filter(u => u !== user));
    console.log(`${req.user.username} deleted account '${user.username}'`);
    res.json({ ok: true });
});

function publicGroups() {
    const users = auth.loadUsers();
    return loadGroups().map(group => ({
        id: group.id,
        name: group.name,
        permissions: group.permissions || [],
        servers: group.id === ADMIN_GROUP ? 'all' : (group.servers ?? 'all'),
        builtIn: group.id === ADMIN_GROUP,
        members: users.filter(u => (u.groups || []).includes(group.id)).map(u => u.username),
    }));
}

function cleanGroupName(name, groups, exceptId) {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (trimmed.length < 1 || trimmed.length > 40) return { error: 'Group names must be 1-40 characters.' };
    if (groups.some(g => g.id !== exceptId && g.name.toLowerCase() === trimmed.toLowerCase())) {
        return { error: `There's already a group called ${trimmed}.` };
    }
    return { name: trimmed };
}

function cleanPermissions(permissions) {
    if (!Array.isArray(permissions)) return { error: 'permissions must be a list' };
    const unknown = permissions.filter(p => !FEATURE_KEYS.includes(p));
    if (unknown.length) return { error: `Unknown feature: ${unknown.join(', ')}` };
    return { permissions: FEATURE_KEYS.filter(k => permissions.includes(k)) };
}

function cleanServers(servers) {
    if (servers === 'all') return { servers };
    if (!Array.isArray(servers) || servers.length > 5000 || servers.some(k => typeof k !== 'string' || k.length > 200)) {
        return { error: "servers must be 'all' or a list of server keys" };
    }
    return { servers: [...new Set(servers)] };
}

function savedServers() {
    const components = readComponents();
    return (Array.isArray(components) ? components : [])
        .filter(c => c && c.ipAddress)
        .map(c => ({ key: serverKey(c), name: c.name || c.ipAddress, ipAddress: c.ipAddress }));
}

router.get('/groups', (req, res) => {
    res.json({ features: FEATURES.filter(f => !f.hidden), groups: publicGroups(), servers: savedServers() });
});

router.post('/groups', (req, res) => {
    const groups = loadGroups();
    const name = cleanGroupName(req.body?.name, groups);
    if (name.error) return res.status(400).json({ error: name.error });
    const perms = cleanPermissions(req.body?.permissions ?? []);
    if (perms.error) return res.status(400).json({ error: perms.error });

    const servers = cleanServers(req.body?.servers ?? []);
    if (servers.error) return res.status(400).json({ error: servers.error });

    const group = {
        id: `g-${crypto.randomBytes(4).toString('hex')}`,
        name: name.name,
        permissions: perms.permissions,
        servers: servers.servers,
        createdAt: new Date().toISOString(),
    };
    groups.push(group);
    saveGroups(groups);
    console.log(`${req.user.username} created group '${group.name}'`);
    res.status(201).json(publicGroups().find(g => g.id === group.id));
});

// { name?, permissions?, servers? }. The Admins group can't be changed.
router.patch('/groups/:id', (req, res) => {
    const groups = loadGroups();
    const group = groups.find(g => g.id === req.params.id);
    if (!group) return res.status(404).json({ error: 'No such group.' });
    if (group.id === ADMIN_GROUP) return res.status(400).json({ error: 'The Admins group always has every feature.' });

    if (req.body?.name !== undefined) {
        const name = cleanGroupName(req.body.name, groups, group.id);
        if (name.error) return res.status(400).json({ error: name.error });
        group.name = name.name;
    }
    if (req.body?.permissions !== undefined) {
        const perms = cleanPermissions(req.body.permissions);
        if (perms.error) return res.status(400).json({ error: perms.error });
        group.permissions = perms.permissions;
    }
    if (req.body?.servers !== undefined) {
        const servers = cleanServers(req.body.servers);
        if (servers.error) return res.status(400).json({ error: servers.error });
        group.servers = servers.servers;
    }
    saveGroups(groups);
    res.json(publicGroups().find(g => g.id === group.id));
});

// Deleting a group takes everyone out of it.
router.delete('/groups/:id', (req, res) => {
    const groups = loadGroups();
    const group = groups.find(g => g.id === req.params.id);
    if (!group) return res.status(404).json({ error: 'No such group.' });
    if (group.id === ADMIN_GROUP) return res.status(400).json({ error: "The Admins group can't be deleted." });

    saveGroups(groups.filter(g => g !== group));
    const users = auth.loadUsers();
    for (const user of users) user.groups = (user.groups || []).filter(id => id !== group.id);
    auth.saveUsers(users);
    console.log(`${req.user.username} deleted group '${group.name}'`);
    res.json({ ok: true });
});

module.exports = {
    router, FEATURES, isAdmin, can, permissionsFor, describeUser, requirePermission, requireAdmin,
    useComponents, serverScope, visibleComponents, deniedTarget, noServerAccess, requireServer, mergeComponents,
    WOL_FIELDS,
};
