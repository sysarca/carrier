import {useEffect, useState} from "react";
import {toggleFullscreen} from "../scripts/fullscreen.js";
import {NavLink} from "react-router";
import '../styles/navbar-styles.css'
import Logo from "./logo.jsx";
import TileIcon from "./tile-icon.jsx";
import UpdateNotice, {REFRESH_EVENT} from "./update-notice.jsx";
import {can, canSeeServers} from "../scripts/access.js";
import {apiFetch} from "../scripts/api.js";

const VERSION = import.meta.env.VITE_CARRIER_VERSION
const BUILT = new Date(import.meta.env.VITE_CARRIER_BUILT).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
})

const isAdmin = (user) => !!user?.isAdmin

// `features`: shown only to users with one of them; `show`: a check of its own.
// `icon` is a TileIcon name, shown in the sidebar (wide windows).
const LINKS = [
    {to: '/', label: 'Home', icon: 'home', end: true},
    {to: '/servers', label: 'Servers', icon: 'servers', show: canSeeServers},
    {to: '/scripts', label: 'Scripts', icon: 'scripts', features: ['scripts', 'scriptsEdit']},
    {to: '/users', label: 'Users', icon: 'users', show: isAdmin},
    {to: '/groups', label: 'Groups', icon: 'groups', show: isAdmin},
    {to: '/settings', label: 'Settings', icon: 'settings'},
    {to: '/help', label: 'Help', icon: 'help'},
]

const HM = {hour: '2-digit', minute: '2-digit'}
const ms = (date) => date.getSeconds() * 1000 + date.getMilliseconds()

// The Carrier server's clock: { skew (server ms - this device's ms), offsetMinutes, zone },
// or null until known (or if the backend is too old to have /time).
function useServerTime() {
    const [server, setServer] = useState(null)
    useEffect(() => {
        async function load() {
            try {
                const sent = Date.now()
                const response = await apiFetch('/time')
                if (!response.ok) return
                const data = await response.json()
                const received = Date.now()
                setServer({skew: data.now - (sent + received) / 2, offsetMinutes: data.offsetMinutes, zone: data.zone})
            } catch { /* keep the last one */ }
        }
        load()
        const timer = setInterval(load, 10 * 60_000)
        window.addEventListener(REFRESH_EVENT, load)
        return () => {
            clearInterval(timer)
            window.removeEventListener(REFRESH_EVENT, load)
        }
    }, [])
    return server
}

function formatOffset(minutes) {
    const sign = minutes < 0 ? '-' : '+'
    const abs = Math.abs(minutes)
    return `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`
}

// This device's time and the Carrier server's, HH:MM each. Wakes on the next
// minute change of either.
function Clock() {
    const server = useServerTime()
    const [now, setNow] = useState(() => new Date())

    useEffect(() => {
        const wait = (date) => {
            const local = 60_000 - ms(date)
            const remote = server ? 60_000 - ms(new Date(date.getTime() + server.skew)) : local
            return Math.min(local, remote) + 50
        }
        let timer = setTimeout(function tick() {
            const date = new Date()
            setNow(date)
            timer = setTimeout(tick, wait(date))
        }, wait(new Date()))
        return () => clearTimeout(timer)
    }, [server])

    // The server's wall-clock time: its clock shifted into its timezone, shown as UTC.
    const serverWall = server && new Date(now.getTime() + server.skew + server.offsetMinutes * 60_000)
    const serverTitle = server && `Carrier server time (${[server.zone, formatOffset(server.offsetMinutes)].filter(Boolean).join(', ')})`

    return (
        <div className={'navbar-clock'}>
            <time className={'navbar-clock-item'} dateTime={now.toISOString()}
                  title={`This device: ${now.toLocaleDateString(undefined, {weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'})}`}>
                <span className={'navbar-clock-label'}>Local</span>
                {now.toLocaleTimeString(undefined, HM)}
            </time>
            {server &&
                <time className={'navbar-clock-item'} title={serverTitle}>
                    <span className={'navbar-clock-label'}>Server</span>
                    {serverWall.toLocaleTimeString(undefined, {...HM, timeZone: 'UTC'})}
                </time>}
        </div>
    )
}

function Navbar({user, onSignOut, onRefresh, refreshing}) {
    function refresh() {
        onRefresh()
        window.dispatchEvent(new Event(REFRESH_EVENT)) // also re-checks for updates
    }

    return (
        <header className={'navbar'}>
            <div className={'navbar-inner'}>
                <div className={'navbar-brand'}>
                    <Logo/>
                    <span>CARRIER</span>
                    {VERSION && <span className={'navbar-version'} title={`Carrier v${VERSION}, built ${BUILT}`}>v{VERSION}</span>}
                </div>

                <nav className={'navbar-links'}>
                    {LINKS.filter(link => (!link.features || can(user, ...link.features)) && (!link.show || link.show(user))).map(link => (
                        <NavLink
                            key={link.to}
                            to={link.to}
                            end={link.end}
                            data-tour={link.to}
                            className={({isActive}) => 'nav-link' + (isActive ? ' active' : '')}
                        >
                            <TileIcon name={link.icon} className={'nav-link-icon'}/>
                            <span>{link.label}</span>
                        </NavLink>
                    ))}
                </nav>

                <div className={'navbar-actions'}>
                    {can(user, 'updates') && <UpdateNotice/>}
                    <button className={'btn-ghost navbar-fullscreen'} onClick={toggleFullscreen}>Fullscreen</button>
                    <button className={'btn-ghost'} onClick={refresh} disabled={refreshing}>
                        {refreshing ? 'Refreshing…' : 'Refresh'}
                    </button>
                    <div className={'navbar-user'}>
                        <span className={'avatar'}>{user?.username?.[0]}</span>
                        <span className={'navbar-username'}>{user?.username}</span>
                    </div>
                    <button onClick={onSignOut}>Sign out</button>
                    <Clock/>
                </div>
            </div>
        </header>
    )
}

export default Navbar
