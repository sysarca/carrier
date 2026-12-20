import {useLocation} from "react-router";
import {can} from "../scripts/access.js";
import {mbToGb, toNumber} from "../scripts/host-scripts.js";

// The narrow left column on every page: which page you're on, the host's IP
// and whether it's online, and its stats. Pages don't have their own headers.

const PAGES = {
    '/': {eyebrow: 'Overview', title: 'Home'},
    '/servers': {eyebrow: 'Infrastructure', title: 'Servers'},
    '/scripts': {eyebrow: 'Automation', title: 'Scripts'},
    '/users': {eyebrow: 'Administration', title: 'Users'},
    '/groups': {eyebrow: 'Administration', title: 'Groups'},
    '/settings': {eyebrow: 'Preferences', title: 'Settings'},
    '/help': {eyebrow: 'Guides', title: 'Help'},
}

export function StatusBadge({serverStatus}) {
    if (serverStatus === null) return <span className={'status-badge'}>Connecting…</span>
    return serverStatus.online
        ? <span className={'status-badge online'}>Online</span>
        : <span className={'status-badge offline'}>Offline</span>
}

// One stat: label and value on a line, a meter under it. `neutral` meters
// (e.g. containers running) never turn yellow/red.
export function Stat({label, value, unit, percent, loading, neutral, title}) {
    const level = neutral ? '' : percent >= 90 ? 'danger' : percent >= 70 ? 'warn' : ''
    return (
        <div className={'rail-stat'} title={title}>
            <div className={'rail-stat-line'}>
                <span className={'rail-stat-label'}>{label}</span>
                <span className={'rail-stat-value'}>
                    {loading
                        ? <span className={'skeleton rail-skeleton'}/>
                        : <>{value ?? '—'}{value !== null && unit && <span className={'stat-unit'}>{unit}</span>}</>}
                </span>
            </div>
            <div className={'meter'}>
                <div className={`meter-fill ${level}`}
                     style={{width: `${Math.min(Math.max(percent ?? 0, 0), 100)}%`}}/>
            </div>
        </div>
    )
}

export default function HostRail({user, hostIp, serverStatus}) {
    const {pathname} = useLocation()
    const page = PAGES[pathname] || {eyebrow: 'Carrier', title: ''}
    const canSeeStats = can(user, 'dashboard')

    const loading = serverStatus === null
    const offline = serverStatus?.online === false
    const cpu = toNumber(serverStatus?.cpu)
    const memUsed = toNumber(serverStatus?.memUsed)
    const memTotal = toNumber(serverStatus?.memTotal)
    const memPct = memUsed !== null && memTotal ? (memUsed / memTotal) * 100 : null
    const disk = toNumber(serverStatus?.diskPct)
    const running = toNumber(serverStatus?.containersRunning)
    const total = toNumber(serverStatus?.containersTotal)

    return (
        <aside className={'host-rail'}>
            <div className={'rail-page'}>
                <p className={'eyebrow'}>{page.eyebrow}</p>
                <h1>{page.title}</h1>
            </div>

            <div className={'rail-host'}>
                <p className={'eyebrow'}>Host IP</p>
                <span className={'mono rail-ip'}>{hostIp || '—'}</span>
                {canSeeStats && <StatusBadge serverStatus={serverStatus}/>}
            </div>

            {canSeeStats && offline &&
                <p className={'rail-note rail-alert'}>Couldn't load stats. Check the backend, then Refresh.</p>}
            {!canSeeStats &&
                <p className={'rail-note'}>Server stats aren't included in your account's access.</p>}

            {canSeeStats &&
                <div className={'rail-stats'}>
                    <Stat label={'CPU'} loading={loading} percent={cpu} title={'Current CPU usage'}
                          value={cpu !== null ? cpu.toFixed(0) : null} unit={'%'}/>
                    <Stat label={'Mem'} loading={loading} percent={memPct}
                          title={memUsed !== null && memTotal ? `${mbToGb(memUsed)} of ${mbToGb(memTotal)} GB RAM in use` : 'RAM in use'}
                          value={memUsed !== null ? mbToGb(memUsed) : null} unit={memTotal ? `/${mbToGb(memTotal)}G` : 'G'}/>
                    <Stat label={'Disk'} loading={loading} percent={disk} title={'Root filesystem'}
                          value={disk} unit={'%'}/>
                    <Stat label={'Ctrs'} loading={loading} neutral
                          percent={running !== null && total ? (running / total) * 100 : null}
                          title={total !== null ? `${running ?? 0} of ${total} Docker containers running` : 'Docker containers'}
                          value={running} unit={total !== null ? `/${total}` : ''}/>
                </div>}
        </aside>
    )
}
