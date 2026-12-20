import {useEffect, useState} from "react";
import '../styles/rack-styles.css'
import {signOut} from "../scripts/api.js";
import {toggleFullscreen} from "../scripts/fullscreen.js";
import {can} from "../scripts/access.js";
import {load} from "../scripts/database-scripts.js";
import {listScripts} from "../scripts/saved-scripts.js";
import {executeOnTerminal, pingServer} from "../scripts/server-scripts.js";
import {fetchHostInfo, fetchServerStatus, mbToGb, toNumber} from "../scripts/host-scripts.js";
import {processDiscoverResult} from "../scripts/processors/discoverProcessor.js";
import {processPingResults} from "../scripts/processors/pingResultProcessor.js";
import {shortcut} from "../scripts/home-shortcuts.js";
import {
    MAX_RACK_TILES, isServerTile, loadRackTiles, rackOptions, saveRackTiles,
} from "../scripts/rack-tiles.js";
import {Stat, StatusBadge} from "../constants/host-rail.jsx";
import TileIcon from "../constants/tile-icon.jsx";
import Logo from "../constants/logo.jsx";

// Carrier on a 1U rack-mount screen (1424×280). A branded bar across the
// top (who is signed in, Edit tiles), then a card on the left with the time
// above the host's stats, and up to four tiles the user picks.
// There are no other pages here; the full app is on any other screen size.

// The version tag beside the brand, as in the navbar.
const VERSION = import.meta.env.VITE_CARRIER_VERSION
const BUILT = new Date(import.meta.env.VITE_CARRIER_BUILT).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
})

const STATS_EVERY_MS = 30_000
const PING_EVERY_MS = 60_000

// Outside the component: the React compiler doesn't allow new Date() inside it.
const currentTime = () => new Date()

const plural = (n, word) => `${word}${n === 1 ? '' : 's'}`

function Clock() {
    const [now, setNow] = useState(currentTime)
    useEffect(() => {
        const timer = setInterval(() => setNow(currentTime()), 1000)
        return () => clearInterval(timer)
    }, []);

    // hour and minute in the screen's own 12/24-hour style; seconds smaller.
    const time = now.toLocaleTimeString([], {hour: 'numeric', minute: '2-digit'})
    const seconds = String(now.getSeconds()).padStart(2, '0')
    return (
        <div className={'rack-clock'}>
            <time className={'rack-time mono'} dateTime={now.toISOString()}>
                {time}<span className={'rack-seconds'}>{seconds}</span>
            </time>
            <span className={'rack-date'}>
                {now.toLocaleDateString([], {weekday: 'long', month: 'long', day: 'numeric'})}
            </span>
        </div>
    )
}

// Pings one address quietly: true/false, or null when it couldn't be run.
async function pingQuietly(ip) {
    try {
        const response = await pingServer(ip)
        if (!response?.ok) return null
        return processPingResults((await response.text()).split('\n'))
    } catch (err) {
        console.error(err)
        return null
    }
}

function RackTile({icon, label, readout, hint, state, busy, onClick}) {
    const Tag = onClick ? 'button' : 'div'
    return (
        <Tag type={onClick ? 'button' : undefined} onClick={onClick}
             className={`rack-tile${busy ? ' is-busy' : ''}${state ? ` is-${state}` : ''}`}>
            <TileIcon name={icon} className={'rack-tile-watermark'}/>
            <span className={'rack-tile-top'}>
                <TileIcon name={icon} className={'rack-tile-icon'}/>
                {readout !== undefined && readout !== null &&
                    <span className={'rack-tile-readout mono'}>{readout}</span>}
            </span>
            <span className={'rack-tile-bottom'}>
                <span className={'rack-tile-label'}>{label}</span>
                {hint && <span className={'rack-tile-hint'}>{hint}</span>}
            </span>
        </Tag>
    )
}

// Choosing the tiles: every option as a toggle, numbered in the order picked.
function TilePicker({options, tiles, nameOf, onToggle}) {
    const full = tiles.length >= MAX_RACK_TILES
    const all = [...options.shortcuts, ...options.servers]
    return (
        <div className={'rack-picker'}>
            <p className={'rack-picker-note'}>
                Pick up to {MAX_RACK_TILES} tiles · {tiles.length} chosen
            </p>
            <div className={'rack-picker-options'}>
                {all.map(id => {
                    const order = tiles.indexOf(id)
                    const chosen = order >= 0
                    return (
                        <button key={id} type={'button'} aria-pressed={chosen}
                                className={`rack-option${chosen ? ' is-chosen' : ''}`}
                                disabled={!chosen && full} onClick={() => onToggle(id)}>
                            <TileIcon name={isServerTile(id) ? 'servers' : id} className={'rack-option-icon'}/>
                            <span className={'rack-option-name'}>{nameOf(id)}</span>
                            {chosen && <span className={'rack-option-order mono'}>{order + 1}</span>}
                        </button>
                    )
                })}
                {all.length === 0 && <p className={'rack-picker-note'}>Nothing is available to your account.</p>}
            </div>
        </div>
    )
}

export default function RackView({user}) {
    const canSeeStats = can(user, 'dashboard')

    const [serverStatus, setServerStatus] = useState(null) // null = loading
    const [hostIp, setHostIp] = useState('')
    const [components, setComponents] = useState([])
    const [scriptCount, setScriptCount] = useState(null)
    const [scan, setScan] = useState(null)
    const [scanning, setScanning] = useState(false)
    const [pings, setPings] = useState({}) // ip -> true/false/null

    const [tileIds, setTileIds] = useState(() => loadRackTiles(user))
    const [editing, setEditing] = useState(false)

    // Refresh reloads everything on screen: bumping the key re-runs the effects.
    const [refreshKey, setRefreshKey] = useState(0)
    const [refreshing, setRefreshing] = useState(false)
    function refresh() {
        setRefreshing(true)
        setRefreshKey(key => key + 1)
    }

    const options = rackOptions(user, components)
    const available = new Set([...options.shortcuts, ...options.servers])
    const tiles = tileIds.filter(id => available.has(id))

    const componentOf = (id) => components.find(c => `server:${c.id}` === id)
    const nameOf = (id) => isServerTile(id) ? (componentOf(id)?.name || 'Server') : shortcut(id)?.label

    function toggleTile(id) {
        const next = tiles.includes(id)
            ? tiles.filter(t => t !== id)
            : [...tiles, id].slice(0, MAX_RACK_TILES)
        setTileIds(next)
        saveRackTiles(user, next)
    }

    // Stats now and every 30 seconds; the host's IP once.
    useEffect(() => {
        if (!canSeeStats) return
        const refresh = () => fetchServerStatus()
            .then(setServerStatus)
            .catch(err => {
                console.error('fetchServerStatus error', err)
                setServerStatus({online: false})
            })
        refresh()
        const timer = setInterval(refresh, STATS_EVERY_MS)
        return () => clearInterval(timer)
    }, [canSeeStats, refreshKey]);

    useEffect(() => {
        Promise.allSettled([
            fetchHostInfo().then(({ip}) => setHostIp(ip)).catch(err => console.error('fetchHostInfo error', err)),
            load('components', []).then(list => setComponents(list || [])).catch(console.error),
            can(user, 'scripts', 'scriptsEdit') &&
                listScripts().then(list => setScriptCount(list.length)).catch(console.error),
        ]).then(() => setRefreshing(false))
    }, [user, refreshKey]);

    // Ping the servers on screen now and every minute.
    const pingIps = tiles.filter(isServerTile).map(id => componentOf(id)?.ipAddress).filter(Boolean)
    const pingKey = pingIps.join(',')
    useEffect(() => {
        if (!pingKey) return
        const ips = pingKey.split(',')
        const pingAll = () => ips.forEach(ip =>
            pingQuietly(ip).then(online => setPings(prev => ({...prev, [ip]: online}))))
        pingAll()
        const timer = setInterval(pingAll, PING_EVERY_MS)
        return () => clearInterval(timer)
    }, [pingKey, refreshKey]);

    async function runDiscover() {
        if (scanning) return
        setScanning(true)
        try {
            const response = await executeOnTerminal('discoverDevices')
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const result = processDiscoverResult(await response.text())
            if (!result.error && !result.subnet) result.error = 'Scan failed'
            setScan(result)
        } catch (err) {
            console.error(err)
            setScan({devices: [], error: 'Scan failed'})
        }
        setScanning(false)
    }

    const saved = components.filter(c => c.ipAddress)
    const wakeable = saved.filter(c => c.macAddress)

    function tileProps(id) {
        if (isServerTile(id)) {
            const component = componentOf(id)
            const online = pings[component?.ipAddress]
            return {
                icon: 'servers', label: component?.name || 'Server',
                hint: component?.ipAddress,
                readout: online === undefined ? '…' : online ? 'Up' : online === false ? 'Down' : '?',
                state: online ? 'up' : online === false ? 'down' : undefined,
            }
        }
        const base = {icon: id, label: shortcut(id).label}
        switch (id) {
            case 'discover':
                return {...base, busy: scanning, onClick: runDiscover,
                    readout: scanning ? '…' : scan && !scan.error ? scan.devices.length : null,
                    hint: scanning ? 'Scanning…' : scan?.error || (scan ? `devices on ${scan.subnet}` : 'Tap to scan your network')}
            case 'savedServers':
                return {...base, readout: saved.length,
                    hint: saved.length ? plural(saved.length, 'saved server') : 'None saved yet'}
            case 'wake':
                return {...base, readout: wakeable.length,
                    hint: wakeable.length ? `${plural(wakeable.length, 'device')} with a MAC` : 'No MAC addresses yet'}
            case 'scripts':
                return {...base, readout: scriptCount,
                    hint: scriptCount ? plural(scriptCount, 'saved script') : 'No saved scripts'}
            default:
                return base
        }
    }

    // Stats, as in the main app's left rail.
    const loading = serverStatus === null
    const cpu = toNumber(serverStatus?.cpu)
    const memUsed = toNumber(serverStatus?.memUsed)
    const memTotal = toNumber(serverStatus?.memTotal)
    const memPct = memUsed !== null && memTotal ? (memUsed / memTotal) * 100 : null
    const disk = toNumber(serverStatus?.diskPct)
    const running = toNumber(serverStatus?.containersRunning)
    const total = toNumber(serverStatus?.containersTotal)

    return (
        <div className={'rack-view'}>
            <header className={'rack-bar'}>
                <div className={'rack-brand'}>
                    <Logo size={20}/>
                    <span className={'rack-brand-name'}>CARRIER</span>
                    {VERSION && <span className={'navbar-version'} title={`Carrier v${VERSION}, built ${BUILT}`}>v{VERSION}</span>}
                    <span className={'rack-brand-page'}>{editing ? 'Edit tiles' : 'Home'}</span>
                </div>
                <div className={'rack-bar-tools'}>
                    <button type={'button'} className={`button-small${editing ? ' btn-primary' : ' btn-ghost'}`}
                            onClick={() => setEditing(!editing)}>
                        {editing ? 'Done' : 'Edit tiles'}
                    </button>
                    <span className={'rack-user'} title={'Signed in'}>
                        <span className={'rack-user-dot'} aria-hidden={'true'}/>
                        {user.username}
                    </span>
                    <button type={'button'} className={'button-small btn-ghost'} onClick={signOut}>Sign Out</button>
                    <span className={'rack-bar-divider'} aria-hidden={'true'}/>
                    <button type={'button'} className={'button-small btn-ghost'} onClick={toggleFullscreen}>Fullscreen</button>
                    <button type={'button'} className={'button-small btn-ghost'} onClick={refresh} disabled={refreshing}>
                        {refreshing ? 'Refreshing…' : 'Refresh'}
                    </button>
                </div>
            </header>

            <section className={'rack-side'} aria-label={'Time and server'}>
                <div className={'rack-side-top'}>
                    <Clock/>
                    <div className={'rack-host'}>
                        {canSeeStats && <StatusBadge serverStatus={serverStatus}/>}
                        <span className={'mono rack-ip'}>{hostIp || '—'}</span>
                    </div>
                </div>

                {canSeeStats
                    ? <div className={'rack-stats'}>
                        <Stat label={'CPU'} loading={loading} percent={cpu}
                              value={cpu !== null ? cpu.toFixed(0) : null} unit={'%'}/>
                        <Stat label={'Mem'} loading={loading} percent={memPct}
                              value={memUsed !== null ? mbToGb(memUsed) : null} unit={memTotal ? `/${mbToGb(memTotal)}G` : 'G'}/>
                        <Stat label={'Disk'} loading={loading} percent={disk} value={disk} unit={'%'}/>
                        <Stat label={'Ctrs'} loading={loading} neutral
                              percent={running !== null && total ? (running / total) * 100 : null}
                              value={running} unit={total !== null ? `/${total}` : ''}/>
                      </div>
                    : <p className={'rack-note'}>Server stats aren't included in your account's access.</p>}
            </section>
            <section className={'rack-main'} aria-label={'Home'}>
                {editing
                    ? <TilePicker options={options} tiles={tiles} nameOf={nameOf} onToggle={toggleTile}/>
                    : <div className={'rack-tiles'} style={{'--rack-cols': Math.max(tiles.length, 1)}}>
                        {tiles.map(id => <RackTile key={id} {...tileProps(id)}/>)}
                        {tiles.length === 0 &&
                            <button type={'button'} className={'rack-tile rack-tile-empty'} onClick={() => setEditing(true)}>
                                <span className={'rack-tile-label'}>+ Choose up to {MAX_RACK_TILES} tiles</span>
                            </button>}
                      </div>}
            </section>

        </div>
    )
}
