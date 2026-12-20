import {can} from "./access.js";
import {shortcut} from "./home-shortcuts.js";

// The tiles on the 1U rack screen (rack-view.jsx): up to MAX_RACK_TILES,
// chosen per user and kept in this browser, apart from the main Home's tiles.
// A tile is either a live-count shortcut (an id from home-shortcuts.js) or a
// saved server, `server:<component id>`, showing whether it answers ping.

export const MAX_RACK_TILES = 4

// Shortcuts that show a live number. The rack screen has no other pages to
// open, so shortcuts that only link somewhere are left out.
export const RACK_SHORTCUTS = ['discover', 'savedServers', 'wake', 'scripts']

export const DEFAULT_RACK_TILES = ['savedServers', 'discover']

export const serverTileId = (component) => `server:${component.id}`
export const isServerTile = (id) => id.startsWith('server:')

// What `user` may put on the rack screen, given the saved servers.
export function rackOptions(user, components) {
    const shortcuts = RACK_SHORTCUTS.filter(id => shortcut(id)?.allowed(user))
    const servers = can(user, 'servers')
        ? (components || []).filter(c => c.ipAddress).map(serverTileId)
        : []
    return {shortcuts, servers}
}

const storageKey = (user) => `carrier-rack-tiles:${user?.username || ''}`

export function loadRackTiles(user) {
    try {
        const saved = JSON.parse(localStorage.getItem(storageKey(user)))
        if (Array.isArray(saved)) return saved.filter(id => typeof id === 'string').slice(0, MAX_RACK_TILES)
    } catch { /* fall back to the defaults */ }
    return DEFAULT_RACK_TILES
}

export function saveRackTiles(user, ids) {
    localStorage.setItem(storageKey(user), JSON.stringify(ids.slice(0, MAX_RACK_TILES)))
}
