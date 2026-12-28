import {useEffect, useMemo, useRef, useState} from "react";
import {createPortal} from "react-dom";
import {useSearchParams} from "react-router";
import {deleteFiles, fetchFile, listFiles, readFile, saveBlob, transferFiles, uploadFile} from "../scripts/file-scripts.js";
import {can} from "../scripts/access.js";
import {enterFullscreen, fullscreenElement, leaveFullscreen} from "../scripts/fullscreen.js";
import {lastSshUser, rememberSshUser} from "../scripts/saved-scripts.js";
import {Check, ConfirmModal, PasswordInput} from "./user-admin.jsx";

// Browse the files on a saved server over SSH: folders, previews and
// downloads, and (with "Copy and move files") copying and moving between
// folders and servers: tick items, Copy or Cut, go anywhere, Paste. The server and folder are in the URL (?server=&path=),
// so the browser's back and forward buttons work. It's shown as the File
// Explorer view on the Servers page, which keeps its own ?view= in the URL. SSH logins are kept in
// memory per server until the page is left; they're never saved.

const HIDDEN_KEY = 'carrier-files-show-hidden'
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i
const MAX_IMAGE_PREVIEW = 20 * 1024 * 1024
const PLACES = [
    {label: 'Home', path: '~'},
    {label: 'Root', path: '/'},
    {label: 'Config', path: '/etc'},
    {label: 'Logs', path: '/var/log'},
    {label: 'Opt', path: '/opt'},
    {label: 'Mounts', path: '/mnt'},
]

const isFolder = (entry) => entry.type === 'dir' || (entry.type === 'link' && entry.targetType === 'dir')
const joinPath = (dir, name) => (dir === '/' ? '' : dir) + '/' + name
const parentOf = (path) => path.replace(/\/[^/]*$/, '') || '/'

function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`
    const units = ['KB', 'MB', 'GB', 'TB']
    let value = bytes / 1024
    let unit = 0
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024
        unit++
    }
    return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

function formatDate(ms) {
    if (!ms) return ''
    const date = new Date(ms)
    const sameYear = date.getFullYear() === new Date().getFullYear()
    return date.toLocaleString(undefined, {
        month: 'short', day: 'numeric', year: sameYear ? undefined : 'numeric',
        hour: sameYear ? 'numeric' : undefined, minute: sameYear ? '2-digit' : undefined,
    })
}

// ---------- icons ----------

function Icon({children}) {
    return (
        <svg className={'file-icon'} width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
             strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            {children}
        </svg>
    )
}

function EntryIcon({entry}) {
    if (isFolder(entry)) {
        return <span className={'file-icon-folder'}><Icon><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></Icon></span>
    }
    if (entry.type === 'link' && entry.targetType === 'broken') {
        return <span className={'file-icon-broken'}><Icon><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1M4 4l16 16"/></Icon></span>
    }
    if (entry.type === 'other') {
        return <Icon><circle cx="12" cy="12" r="8"/><path d="M12 8v4M12 16h.01"/></Icon>
    }
    if (IMAGE_EXT.test(entry.name)) {
        return <Icon><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 17l-5-5-9 8"/></Icon>
    }
    return <Icon><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/></Icon>
}

// ---------- login ----------

function LoginModal({server, initial, error, onCancel, onSubmit}) {
    const [login, setLogin] = useState(initial)
    return createPortal(
        <div className={'modal'} onClick={onCancel}>
            <form className={'modal-content flex-column gap-1'} onClick={(e) => e.stopPropagation()}
                  onSubmit={(e) => { e.preventDefault(); onSubmit({...login, user: login.user.trim()}) }}>
                <div className={'flex space-between'} style={{alignItems: 'center'}}>
                    <h3>Browse {server.name || server.ipAddress}</h3>
                    <button type={'button'} className={'btn-ghost button-small'} onClick={onCancel}>✕</button>
                </div>
                <p className={'stat-detail'}>
                    Log in to {server.ipAddress} over SSH. The password is kept only until you leave this page.
                </p>
                {error && <p className={'auth-error'}>{error}</p>}
                <input value={login.user} placeholder={'SSH user'} autoFocus={!login.user}
                       autoCapitalize={'off'} autoComplete={'off'}
                       onChange={(e) => setLogin({...login, user: e.target.value})}/>
                <PasswordInput value={login.password} placeholder={'Password'} autoFocus={!!login.user}
                               onChange={(password) => setLogin({...login, password})}/>
                <div className={'flex gap-half'} style={{alignItems: 'center'}}>
                    <Check checked={login.sudo} label={'Browse with sudo'}
                           onChange={(sudo) => setLogin({...login, sudo})}/>
                    <span onClick={() => setLogin({...login, sudo: !login.sudo})}>
                        Browse as root with sudo <span className={'stat-detail'}>(uses the same password)</span>
                    </span>
                </div>
                <div className={'flex gap-half'} style={{justifyContent: 'flex-end'}}>
                    <button type={'button'} onClick={onCancel}>Cancel</button>
                    <button type={'submit'} className={'btn-primary'} disabled={!login.user.trim()}>Browse</button>
                </div>
            </form>
        </div>,
        document.body
    )
}

// ---------- file viewer ----------

// What the viewer can show, by extension. Media is downloaded whole into the
// browser, so each kind has a size limit; past it, it's offered as a download.
const PREVIEWS = [
    {kind: 'image', max: MAX_IMAGE_PREVIEW, types: {
        png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
        svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif'}},
    {kind: 'video', max: 200 * 1024 * 1024, types: {
        mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mov: 'video/quicktime'}},
    {kind: 'audio', max: 100 * 1024 * 1024, types: {
        mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg',
        flac: 'audio/flac', m4a: 'audio/mp4', aac: 'audio/aac'}},
    {kind: 'pdf', max: 50 * 1024 * 1024, types: {pdf: 'application/pdf'}},
]

// -> {kind, type, tooBig} for media, or {kind: 'text'} (the backend says if it's binary).
function previewOf(entry) {
    const ext = /\.([^./]+)$/.exec(entry.name)?.[1].toLowerCase()
    for (const preview of PREVIEWS) {
        const type = ext && preview.types[ext]
        if (type) return {kind: preview.kind, type, tooBig: entry.size > preview.max}
    }
    return {kind: 'text'}
}

const isImageEntry = (entry) => previewOf(entry).kind === 'image'

// files: the folder's openable files in the order shown, [{entry, path}].
// ←/→ step through the images when an image is open, otherwise through all the files.
function FileViewer({login: initialLogin, files, startPath, thumbs, onClose}) {
    const [login] = useState(initialLogin) // fixed while it's open
    const [path, setPath] = useState(startPath)
    const [loaded, setLoaded] = useState({}) // path -> {data} | {error}, kept while open
    const [progress, setProgress] = useState(null) // {path, received, total} while media loads
    const [download, setDownload] = useState(null) // {path, received, total} | {path, error}
    const [full, setFull] = useState(false) // fills the screen, or the window where fullscreen isn't allowed
    const viewer = useRef(null)
    const urls = useRef([])

    const current = files.find(f => f.path === path) || files[0]
    const entry = current.entry
    const preview = previewOf(entry)
    const isMedia = preview.kind !== 'text'
    const pool = preview.kind === 'image' ? files.filter(f => isImageEntry(f.entry)) : files
    const index = pool.findIndex(f => f.path === current.path)
    const prev = index > 0 ? pool[index - 1] : null
    const next = index < pool.length - 1 ? pool[index + 1] : null

    // An image whose thumbnail is already loaded shows at once.
    const thumb = preview.kind === 'image' ? thumbs?.peek(current.path) : null
    const state = loaded[current.path] || (thumb?.url ? {data: {url: thumb.url}} : undefined)

    useEffect(() => {
        if (state || (isMedia && preview.tooBig)) return
        let cancelled = false
        const target = current.path
        const load = isMedia
            ? fetchFile(login, target, (received, total) => {
                if (!cancelled) setProgress({path: target, received, total})
            }).then(blob => {
                const url = URL.createObjectURL(new Blob([blob], {type: preview.type}))
                urls.current.push(url)
                return {url}
            })
            : readFile(login, target)
        // Finished loads are kept even if you've moved on, so going back is instant.
        load
            .then(data => setLoaded(prev => ({...prev, [target]: {data}})))
            .catch(err => { if (!cancelled) setLoaded(prev => ({...prev, [target]: {error: err.message}})) })
        return () => { cancelled = true }
    }, [current.path]) // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => () => urls.current.forEach(url => URL.revokeObjectURL(url)), [])

    function toggleFull() {
        if (fullscreenElement() === viewer.current) leaveFullscreen() // the change event below updates `full`
        else if (full) setFull(false)
        else {
            setFull(true)
            enterFullscreen(viewer.current)
        }
    }

    // Follows fullscreen being left another way (Esc, the browser's own controls).
    useEffect(() => {
        const onChange = () => setFull(!!viewer.current && fullscreenElement() === viewer.current)
        document.addEventListener('fullscreenchange', onChange)
        document.addEventListener('webkitfullscreenchange', onChange)
        return () => {
            document.removeEventListener('fullscreenchange', onChange)
            document.removeEventListener('webkitfullscreenchange', onChange)
        }
    }, [])

    useEffect(() => {
        const onKey = (e) => {
            if (e.key === 'Escape') {
                // Esc leaves fullscreen first, then closes the viewer.
                if (!full) onClose()
                else if (fullscreenElement() !== viewer.current) setFull(false)
            }
            else if (e.altKey || e.ctrlKey || e.metaKey || e.target.closest?.('input, textarea, video, audio')) return
            else if (e.key === 'ArrowLeft' && prev) { e.preventDefault(); setPath(prev.path) }
            else if (e.key === 'ArrowRight' && next) { e.preventDefault(); setPath(next.path) }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
    }, [onClose, prev, next, full])

    async function save() {
        const target = current.path
        const name = entry.name
        setDownload({path: target, received: 0, total: entry.size})
        try {
            const blob = await fetchFile(login, target, (received, total) => setDownload({path: target, received, total}))
            saveBlob(blob, name)
            setDownload(null)
        } catch (err) {
            setDownload({path: target, error: err.message})
        }
    }

    const {data, error} = state || {}
    const loading = !state && !(isMedia && preview.tooBig)
    const loadProgress = loading && progress?.path === current.path && progress.total
        ? Math.floor(progress.received / progress.total * 100) : null
    const lines = data?.content?.split('\n')
    const downloading = download && !download.error

    return createPortal(
        <div className={'modal'} onClick={onClose}>
            <div ref={viewer} className={`modal-content file-viewer flex-column gap-1${full ? ' is-full' : ''}`} onClick={(e) => e.stopPropagation()}>
                <div className={'flex space-between gap-half'} style={{alignItems: 'flex-start'}}>
                    <div style={{minWidth: 0}}>
                        <h3 className={'file-viewer-name'}>{entry.name}</h3>
                        <p className={'stat-detail file-viewer-path'}>
                            {current.path} · {formatSize(entry.size)} · {entry.mode} {entry.owner}:{entry.group}
                        </p>
                    </div>
                    <div className={'flex gap-half'} style={{flexShrink: 0, alignItems: 'center'}}>
                        {pool.length > 1 && <>
                            <button className={'btn-ghost button-small'} disabled={!prev} title={'Previous (←)'}
                                    onClick={() => setPath(prev.path)}>←</button>
                            <span className={'stat-detail files-num'}>{index + 1} / {pool.length}</span>
                            <button className={'btn-ghost button-small'} disabled={!next} title={'Next (→)'}
                                    onClick={() => setPath(next.path)}>→</button>
                        </>}
                        <button className={'btn-primary button-small'} onClick={save}
                                disabled={downloading && download.path === current.path}>
                            {downloading && download.path === current.path
                                ? `Downloading… ${download.total ? Math.floor(download.received / download.total * 100) + '%' : formatSize(download.received)}`
                                : 'Download'}
                        </button>
                        <button className={'btn-ghost button-small'} onClick={toggleFull}>
                            {full ? 'Exit fullscreen' : 'Fullscreen'}
                        </button>
                        <button className={'btn-ghost button-small'} onClick={onClose}>✕</button>
                    </div>
                </div>
                {download?.error && download.path === current.path &&
                    <p className={'auth-error'}>Download failed: {download.error}</p>}

                <div className={'file-viewer-body'}>
                    {loading && (loadProgress === null
                        ? <span className={'skeleton'}/>
                        : <p className={'stat-detail'}>Loading… {loadProgress}%</p>)}
                    {error && <p className={'auth-error'}>{error}</p>}
                    {isMedia && preview.tooBig &&
                        <p className={'stat-detail'}>This {preview.kind === 'pdf' ? 'PDF' : preview.kind} is too big to preview here ({formatSize(entry.size)}). Download it instead.</p>}

                    {data?.url && preview.kind === 'image' &&
                        <img className={'file-viewer-image'} src={data.url} alt={entry.name}/>}
                    {data?.url && preview.kind === 'video' &&
                        <video key={data.url} className={'file-viewer-media'} src={data.url} controls/>}
                    {data?.url && preview.kind === 'audio' &&
                        <audio key={data.url} className={'file-viewer-audio'} src={data.url} controls/>}
                    {data?.url && preview.kind === 'pdf' &&
                        <iframe className={'file-viewer-pdf'} src={data.url} title={entry.name}/>}

                    {data?.binary &&
                        <p className={'stat-detail'}>This looks like a binary file, so it can't be shown here. Download it instead.</p>}
                    {lines &&
                        <pre className={'file-viewer-text'}>
                            <code>
                                {lines.map((line, i) => (
                                    <span key={i} className={'file-line'}><span className={'file-line-no'}>{i + 1}</span>{line}{'\n'}</span>
                                ))}
                            </code>
                        </pre>}
                    {data?.truncated && !data.binary &&
                        <p className={'stat-detail'}>Showing the first {formatSize(data.content.length)} of {formatSize(data.size)}. Download it to see the rest.</p>}
                </div>
            </div>
        </div>,
        document.body
    )
}

// ---------- thumbnails ----------

const VIEW_KEY = 'carrier-files-view'
const VIEWS = [
    {key: 'list', label: 'List', title: 'Details list'},
    {key: 'small', label: 'S', title: 'Small thumbnails'},
    {key: 'medium', label: 'M', title: 'Medium thumbnails'},
    {key: 'large', label: 'L', title: 'Large thumbnails'},
    {key: 'xl', label: 'XL', title: 'Extra large thumbnails'},
]
const THUMB_MAX = 8 * 1024 * 1024 // bigger images just get an icon
const THUMB_CONCURRENCY = 3 // each thumbnail is its own SSH login

const canThumb = (entry) => !isFolder(entry) && entry.type !== 'other'
    && !(entry.type === 'link' && entry.targetType === 'broken')
    && isImageEntry(entry) && entry.size <= THUMB_MAX

// Loads image thumbnails a few at a time, newest request first (so what you
// scrolled to comes before what you scrolled past), and keeps them until the
// login changes. Results: {url} | {error}.
function createThumbLoader(login) {
    const done = new Map()
    const waiting = new Map() // path -> Set of callbacks, while queued or loading
    const queue = []
    const urls = []
    let active = 0
    let closed = false

    function pump() {
        while (!closed && active < THUMB_CONCURRENCY && queue.length) {
            const {path, type} = queue.pop()
            if (!waiting.get(path)?.size) {
                waiting.delete(path) // nobody wants it any more
                continue
            }
            active++
            fetchFile(login, path)
                .then(blob => {
                    if (closed) return null
                    const url = URL.createObjectURL(new Blob([blob], {type}))
                    urls.push(url)
                    return {url}
                })
                .catch(err => ({error: err.message}))
                .then(result => {
                    active--
                    if (result) {
                        done.set(path, result)
                        waiting.get(path)?.forEach(cb => cb(result))
                    }
                    waiting.delete(path)
                    pump()
                })
        }
    }

    return {
        peek: (path) => done.get(path) || null,
        // Calls cb(result) once it's loaded. Returns a function to stop waiting.
        request(path, type, cb) {
            if (done.has(path)) {
                cb(done.get(path))
                return () => {}
            }
            let callbacks = waiting.get(path)
            if (!callbacks) {
                callbacks = new Set()
                waiting.set(path, callbacks)
                queue.push({path, type})
            }
            callbacks.add(cb)
            pump()
            return () => callbacks.delete(cb)
        },
        close() {
            closed = true
            urls.forEach(url => URL.revokeObjectURL(url))
        },
    }
}

function Thumb({entry, path, thumbs}) {
    const ref = useRef(null)
    const usable = !!thumbs && canThumb(entry)
    const [result, setResult] = useState(() => usable ? thumbs.peek(path) : null)

    // Starts loading once the tile is near the screen.
    useEffect(() => {
        if (!usable || result) return
        let release = null
        const observer = new IntersectionObserver(([seen]) => {
            if (!seen.isIntersecting) return
            observer.disconnect()
            release = thumbs.request(path, previewOf(entry).type, setResult)
        }, {rootMargin: '300px'})
        observer.observe(ref.current)
        return () => {
            observer.disconnect()
            release?.()
        }
    }, [usable, thumbs, path]) // eslint-disable-line react-hooks/exhaustive-deps

    const ext = !isFolder(entry) && /\.([^./]{1,5})$/.exec(entry.name)?.[1]
    return (
        <span ref={ref} className={`files-thumb${usable && !result ? ' is-loading' : ''}`}>
            {result?.url
                ? <img src={result.url} alt={''} decoding={'async'} draggable={false}/>
                : <>
                    <EntryIcon entry={entry}/>
                    {ext && <span className={'files-thumb-ext'}>{ext}</span>}
                </>}
        </span>
    )
}

// ---------- page ----------

const COLUMNS = [
    {key: 'name', label: 'Name'},
    {key: 'size', label: 'Size'},
    {key: 'modified', label: 'Modified'},
    {key: 'mode', label: 'Permissions', className: 'file-col-extra'},
    {key: 'owner', label: 'Owner', className: 'file-col-extra'},
]

function sortEntries(entries, {key, desc}) {
    const dir = desc ? -1 : 1
    return [...entries].sort((a, b) => {
        // Folders always come first.
        const folders = Number(isFolder(b)) - Number(isFolder(a))
        if (folders) return folders
        let result
        if (key === 'size' || key === 'modified') result = (a[key] || 0) - (b[key] || 0)
        else result = String(a[key]).localeCompare(String(b[key]), undefined, {numeric: true, sensitivity: 'base'})
        if (!result) result = a.name.localeCompare(b.name, undefined, {numeric: true, sensitivity: 'base'})
        return result * dir
    })
}

export default function Files({user, components}) {
    const canWrite = can(user, 'filesWrite')
    const [params, setSearchParams] = useSearchParams()
    const serverIp = params.get('server') || ''
    const path = params.get('path') || ''

    // Sets server/path, keeping the page's other parameters (the Servers view).
    function setParams(next, options) {
        const merged = Object.fromEntries([...params].filter(([key]) => key !== 'server' && key !== 'path'))
        setSearchParams({...merged, ...next}, options)
    }

    const servers = (components || []).filter(c => c.ipAddress)
    const server = servers.find(s => s.ipAddress === serverIp)

    // ip -> {id, user, password, sudo}, for this visit only.
    const [sessions, setSessions] = useState({})
    const session = sessions[serverIp]
    const [homes, setHomes] = useState({}) // ip -> the SSH user's home folder
    const [reloads, setReloads] = useState(0)
    const [loginPrompt, setLoginPrompt] = useState(null) // {server, initial, error, path}

    // The last folder loaded: {key, listing: {path, entries, truncated, total}} or {key, error}.
    // `key` names the request (server, login, path, refresh count), so the
    // page can tell whether what it has is for what the URL asks for.
    const [loaded, setLoaded] = useState(null)
    const [notice, setNotice] = useState('') // problems from clicks (broken links...)
    const nextSessionId = useRef(1)

    const [showHidden, setShowHidden] = useState(() => localStorage.getItem(HIDDEN_KEY) === '1')
    const [filter, setFilter] = useState('')
    const [sort, setSort] = useState({key: 'name', desc: false})
    const [view, setView] = useState(() => {
        const saved = localStorage.getItem(VIEW_KEY)
        return VIEWS.some(v => v.key === saved) ? saved : 'list'
    })
    const [editingPath, setEditingPath] = useState(null) // the typed path while editing
    const [viewing, setViewing] = useState(null) // {files: [{entry, path}], path}
    const [selection, setSelection] = useState({key: '', names: []}) // ticked items in one folder
    const [clipboard, setClipboard] = useState(null) // {mode: 'copy'|'move', ip, serverName, dir, names}
    const [transfer, setTransfer] = useState(null) // {mode, count, done, total} while copying
    const [deleting, setDeleting] = useState(null) // {ip, dir, names} waiting for "Delete" to be confirmed
    const [upload, setUpload] = useState(null) // {serverName, dir, count, index, name, sent, total} while uploading
    const [dragging, setDragging] = useState(false)
    const uploadAbort = useRef(null) // aborts the file being sent; null when not uploading
    const fileInput = useRef(null)
    useEffect(() => () => uploadAbort.current?.(), []) // leaving the page stops an upload

    const loginOf = (ip, s) => ({user: s.user, password: s.password, sudo: s.sudo, ipAddress: ip})
    // Thumbnails for the current server's login, dropped when it changes.
    const thumbs = useMemo(() => session ? createThumbLoader(loginOf(serverIp, session)) : null, [serverIp, session])
    useEffect(() => () => thumbs?.close(), [thumbs])
    const keyFor = (p) => session ? [serverIp, session.id, p, reloads].join('|') : null
    const wanted = keyFor(path)
    const have = loaded && loaded.key === wanted ? loaded : null
    const listing = have?.listing || null
    const current = !!listing
    const loading = !!wanted && !have
    const error = notice || have?.error || ''

    function go(ip, newPath, options) {
        setParams(newPath ? {server: ip, path: newPath} : {server: ip}, options)
        setFilter('')
        setEditingPath(null)
        setNotice('')
    }

    // Loads the folder in the URL whenever it, the server or the login changes.
    useEffect(() => {
        if (!wanted || have) return
        let stale = false
        listFiles(loginOf(serverIp, session), path)
            .then(result => {
                if (stale) return
                if (!path) setHomes(prev => ({...prev, [serverIp]: result.path}))
                // '' (home) or an un-normalised path: show where we ended up.
                setLoaded({key: keyFor(result.path), listing: result})
                if (result.path !== path) setParams({server: serverIp, path: result.path}, {replace: true})
            })
            .catch(err => {
                if (stale) return
                if (err.loginFailed) {
                    setSessions(prev => {
                        const next = {...prev}
                        delete next[serverIp]
                        return next
                    })
                    setLoginPrompt({
                        server, path,
                        initial: {user: session.user, password: '', sudo: session.sudo},
                        error: err.message,
                    })
                } else {
                    setLoaded({key: wanted, error: err.message})
                }
            })
        return () => { stale = true }
    }, [wanted]) // eslint-disable-line react-hooks/exhaustive-deps

    function openServer(target) {
        if (sessions[target.ipAddress]) {
            go(target.ipAddress, target.ipAddress === serverIp ? path : '')
        } else {
            askLogin(target, target.ipAddress === serverIp ? path : '')
        }
    }

    function askLogin(target, keepPath, sudo = false) {
        const known = sessions[target.ipAddress]
        setLoginPrompt({
            server: target,
            path: keepPath,
            initial: {user: known?.user || lastSshUser(target.ipAddress), password: '', sudo},
            error: '',
        })
    }

    function submitLogin(login) {
        const {server: target, path: keepPath} = loginPrompt
        rememberSshUser(target.ipAddress, login.user)
        setLoginPrompt(null)
        setSessions(prev => ({...prev, [target.ipAddress]: {...login, id: nextSessionId.current++}}))
        go(target.ipAddress, keepPath)
    }

    function logOut(ip) {
        setSessions(prev => {
            const next = {...prev}
            delete next[ip]
            return next
        })
    }

    // "~" and "~/..." mean the SSH user's home folder.
    function resolve(typed) {
        const text = typed.trim()
        if (text === '~' || text.startsWith('~/')) return (homes[serverIp] || '') + text.slice(1) || ''
        return text
    }

    function goToTyped(e) {
        e.preventDefault()
        const target = resolve(editingPath)
        if (target && !target.startsWith('/')) {
            setNotice('Paths need to start with / (or ~ for your home folder).')
            return
        }
        go(serverIp, target)
    }

    function open(entry) {
        const full = joinPath(listing.path, entry.name)
        if (isFolder(entry)) go(serverIp, full)
        else if (entry.type === 'link' && entry.targetType === 'broken') setNotice(`${entry.name} points to ${entry.target}, which doesn't exist.`)
        else if (entry.type === 'other') setNotice(`${entry.name} is a device, socket or pipe, so it can't be opened.`)
        else setViewing({files: openableFiles(), path: full})
    }

    // The files in the order shown (filter, hidden and sort applied), for the viewer's ←/→.
    function openableFiles() {
        return visible
            .filter(e => !isFolder(e) && e.type !== 'other' && !(e.type === 'link' && e.targetType === 'broken'))
            .map(e => ({entry: e, path: joinPath(listing.path, e.name)}))
    }

    function changeView(key) {
        setView(key)
        localStorage.setItem(VIEW_KEY, key)
    }

    function toggleHidden(on) {
        setShowHidden(on)
        localStorage.setItem(HIDDEN_KEY, on ? '1' : '0')
    }

    function sortBy(key) {
        setSort(prev => ({key, desc: prev.key === key ? !prev.desc : key === 'modified' || key === 'size'}))
    }

    const shownPath = current ? listing.path : path
    const crumbs = shownPath && shownPath !== '/'
        ? shownPath.split('/').slice(1).map((name, i, all) => ({name, path: '/' + all.slice(0, i + 1).join('/')}))
        : []

    const needle = filter.trim().toLowerCase()
    const visible = current
        ? sortEntries(listing.entries.filter(e =>
            (showHidden || !e.name.startsWith('.')) && (!needle || e.name.toLowerCase().includes(needle))), sort)
        : []
    const hiddenCount = current && !showHidden ? listing.entries.filter(e => e.name.startsWith('.')).length : 0
    const folderCount = visible.filter(isFolder).length

    // Ticked items, only for the folder they were ticked in (and still there).
    const selectionKey = current ? `${serverIp}|${listing.path}` : ''
    const selected = new Set(selection.key === selectionKey && current
        ? selection.names.filter(name => listing.entries.some(e => e.name === name)) : [])
    const allTicked = visible.length > 0 && visible.every(e => selected.has(e.name))

    function tick(name, on) {
        const names = [...selected].filter(n => n !== name)
        setSelection({key: selectionKey, names: on ? [...names, name] : names})
    }

    function tickAll(on) {
        setSelection({key: selectionKey, names: on ? visible.map(e => e.name) : []})
    }

    function toClipboard(mode) {
        setClipboard({mode, ip: serverIp, serverName: server?.name || serverIp, dir: listing.path, names: [...selected]})
        setSelection({key: '', names: []})
        setNotice('')
    }

    const sameFolder = !!clipboard && current && clipboard.ip === serverIp && clipboard.dir === listing.path
    const pasteBlocked = !clipboard || !current || !!transfer || !!upload || sameFolder
    const pasteLabel = clipboard?.mode === 'move' ? 'Move here' : 'Paste here'
    const serverName = server?.name || serverIp
    const them = clipboard?.names.length === 1 ? 'it' : 'them'

    // What to do next with the clipboard, where the page is now (null: paste can go ahead).
    function pasteHint() {
        if (!sessions[clipboard.ip]) return `You've logged out of ${clipboard.serverName}. Log in to it again so Carrier can read the files.`
        if (!server) return `Next: pick the server to put ${them} on, from the Servers list.`
        if (!session) return `Next: log in to ${serverName}, then open the folder to put ${them} in.`
        if (!current) return 'Opening this folder…'
        if (sameFolder) {
            return `Next: open the folder you want ${them} in. It can be on ${serverName} or on another server from the Servers list. Then press ${pasteLabel}.`
        }
        return null
    }

    const busy = !!transfer || !!upload

    // Uploads files one at a time into the folder shown. Names already there are skipped.
    async function startUpload(files, folders = 0) {
        if (!files.length && !folders) return
        const target = {ip: serverIp, dir: listing.path, login: loginOf(serverIp, session), serverName}
        const taken = new Set(listing.entries.map(e => e.name))
        const todo = files.filter(f => !taken.has(f.name))
        const skipped = files.filter(f => taken.has(f.name)).map(f => f.name)
        const failed = []
        const total = todo.reduce((sum, f) => sum + f.size, 0)
        let before = 0
        let stopped = ''
        setNotice('')
        for (let i = 0; i < todo.length; i++) {
            const file = todo[i]
            setUpload({serverName: target.serverName, dir: target.dir, count: todo.length, index: i, name: file.name, sent: before, total})
            const job = uploadFile(target.login, target.dir, file,
                (sent) => setUpload(prev => prev && {...prev, sent: before + sent}))
            uploadAbort.current = job.abort
            try {
                await job.promise
            } catch (err) {
                if (err.cancelled) { stopped = 'Upload cancelled.'; break }
                if (err.exists) skipped.push(file.name)
                else if (err.loginFailed) { stopped = err.message; break }
                else failed.push(err.message)
            }
            before += file.size
        }
        uploadAbort.current = null
        setUpload(null)
        setReloads(n => n + 1)
        const problems = [
            stopped,
            folders ? `Folders can't be uploaded, only files, so ${folders === 1 ? '1 folder was' : `${folders} folders were`} skipped.` : '',
            skipped.length ? `Skipped ${skipped.length === 1 ? skipped[0] : `${skipped.length} files`}: something with the same name is already there.` : '',
            ...failed,
        ].filter(Boolean)
        if (problems.length) setNotice(problems.join(' '))
    }

    function pickFiles(e) {
        const files = [...e.target.files]
        e.target.value = ''
        startUpload(files)
    }

    const canDrop = canWrite && current && !busy
    function dragOver(e) {
        if (!canDrop || ![...e.dataTransfer.types].includes('Files')) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        if (!dragging) setDragging(true)
    }

    function dragLeave(e) {
        if (!e.currentTarget.contains(e.relatedTarget)) setDragging(false)
    }

    function drop(e) {
        setDragging(false)
        if (!canDrop || ![...e.dataTransfer.types].includes('Files')) return
        e.preventDefault()
        const files = []
        let folders = 0
        const items = [...e.dataTransfer.items].filter(item => item.kind === 'file')
        items.forEach(item => {
            const entry = item.webkitGetAsEntry?.()
            if (entry?.isDirectory) folders++
            else {
                const file = item.getAsFile()
                if (file) files.push(file)
            }
        })
        startUpload(files, folders)
    }

    function askDelete() {
        setDeleting({ip: serverIp, dir: listing.path, names: [...selected]})
    }

    async function confirmDelete() {
        const job = deleting
        await deleteFiles(loginOf(job.ip, sessions[job.ip]), job.dir, job.names)
        setDeleting(null)
        setSelection({key: '', names: []})
        // Don't keep deleted items on the clipboard.
        setClipboard(prev => {
            if (!prev || prev.ip !== job.ip || prev.dir !== job.dir) return prev
            const left = prev.names.filter(n => !job.names.includes(n))
            return left.length ? {...prev, names: left} : null
        })
        setReloads(n => n + 1)
    }

    async function paste() {
        const from = sessions[clipboard.ip]
        if (!from) {
            setNotice(`Log in to ${clipboard.serverName} again to ${clipboard.mode === 'move' ? 'move' : 'copy'} from it.`)
            return
        }
        const job = clipboard
        setNotice('')
        setTransfer({mode: job.mode, count: job.names.length, done: 0, total: null})
        try {
            await transferFiles({
                from: {...loginOf(job.ip, from), dir: job.dir},
                to: {...loginOf(serverIp, session), dir: listing.path},
                names: job.names,
                mode: job.mode,
            }, (done, total) => setTransfer(prev => prev && {...prev, done, total}))
            if (job.mode === 'move') setClipboard(null)
        } catch (err) {
            setNotice(err.message)
        }
        setTransfer(null)
        setReloads(n => n + 1)
    }

    return (
        <div className={'fade-in'}>
            <div className={'files-layout'}>
                <div className={'flex-column gap-1 files-sidebar'}>
                    <div className={'card flex-column gap-half'}>
                        <h3>Servers</h3>
                        {clipboard && servers.length > 1 &&
                            <p className={'stat-detail files-sidebar-hint'}>
                                {clipboard.mode === 'move' ? 'Moving' : 'Copying'}: open any server here to put {them} on it.
                            </p>}
                        {!servers.length && <p className={'stat-detail'}>Save a server on the Servers page first.</p>}
                        {servers.map(s => {
                            const loggedIn = sessions[s.ipAddress]
                            return (
                                <div key={s.id ?? s.ipAddress}
                                     className={`script-item files-server${s.ipAddress === serverIp ? ' is-selected' : ''}`}>
                                    <button type={'button'} className={'files-server-open'} onClick={() => openServer(s)}>
                                        <span className={'script-item-name'}>{s.name || s.ipAddress}</span>
                                        <span className={'stat-detail'}>
                                            {loggedIn ? `${loggedIn.user}@${s.ipAddress}${loggedIn.sudo ? ' · sudo' : ''}` : s.ipAddress}
                                            {clipboard?.ip === s.ipAddress && ' · copying from here'}
                                        </span>
                                    </button>
                                    {loggedIn &&
                                        <button type={'button'} className={'btn-ghost button-small'}
                                                onClick={() => logOut(s.ipAddress)}>Log out</button>}
                                </div>
                            )
                        })}
                    </div>

                    {session &&
                        <div className={'card flex-column gap-half'}>
                            <h3>Places</h3>
                            <div className={'files-places'}>
                                {PLACES.map(place => {
                                    const target = place.path === '~' ? homes[serverIp] || '' : place.path
                                    return (
                                        <button key={place.label} type={'button'}
                                                className={`btn-ghost button-small${current && listing.path === target ? ' is-active' : ''}`}
                                                onClick={() => go(serverIp, target)}>
                                            {place.label}
                                        </button>
                                    )
                                })}
                            </div>
                        </div>}
                </div>

                <div className={`card flex-column gap-1 files-main${dragging ? ' is-dropping' : ''}`}
                     onDragOver={dragOver} onDragLeave={dragLeave} onDrop={drop}>
                    {dragging &&
                        <div className={'files-drop'}>
                            Drop to upload to <strong>{serverName}:{listing?.path}</strong>
                        </div>}

                    {canWrite && upload &&
                        <div className={'files-actions'}>
                            <div className={'files-actions-group files-progress'}>
                                <span>
                                    Uploading {upload.count > 1 ? `${upload.index + 1} of ${upload.count}: ` : ''}{upload.name}
                                    {upload.total ? ` · ${formatSize(upload.sent)} of ${formatSize(upload.total)}` : ''}
                                </span>
                                <div className={'meter'}>
                                    <div className={'meter-fill'}
                                         style={{width: `${upload.total ? Math.min(100, upload.sent / upload.total * 100) : 100}%`}}/>
                                </div>
                                <button className={'btn-ghost button-small'} onClick={() => uploadAbort.current?.()}>Cancel</button>
                            </div>
                            <p className={'stat-detail files-clipboard-hint'}>To {upload.serverName}:{upload.dir}. Keep this page open until it's done.</p>
                        </div>}
                    {canWrite && transfer &&
                        <div className={'files-actions'}>
                            <div className={'files-actions-group files-progress'}>
                                <span>
                                    {transfer.mode === 'move' ? 'Moving' : 'Copying'} {transfer.count} item{transfer.count === 1 ? '' : 's'}…
                                    {transfer.total
                                        ? ` ${formatSize(transfer.done)} of ${formatSize(transfer.total)}`
                                        : transfer.done ? ` ${formatSize(transfer.done)}` : ''}
                                </span>
                                <div className={'meter'}>
                                    <div className={`meter-fill${transfer.total ? '' : ' is-indeterminate'}`}
                                         style={{width: transfer.total ? `${Math.min(100, transfer.done / transfer.total * 100)}%` : '35%'}}/>
                                </div>
                            </div>
                        </div>}

                    {canWrite && clipboard && !transfer &&
                        <div className={'files-actions files-clipboard-bar'}>
                            <div className={'files-actions-group'}>
                                <span className={'files-clipboard'}>
                                    <strong>{clipboard.mode === 'move' ? 'Moving' : 'Copying'} {clipboard.names.length === 1 ? clipboard.names[0] : `${clipboard.names.length} items`}</strong>
                                    <span className={'stat-detail'}> from {clipboard.serverName}:{clipboard.dir}</span>
                                </span>
                                {!pasteHint() &&
                                    <button className={'btn-primary button-small'} onClick={paste} disabled={pasteBlocked}>
                                        {pasteLabel}
                                    </button>}
                                <button className={'btn-ghost button-small'} onClick={() => setClipboard(null)}>Cancel</button>
                            </div>
                            <p className={'stat-detail files-clipboard-hint'}>
                                {pasteHint() || <>{clipboard.mode === 'move' ? 'Move' : 'Copy'} {them} into <strong>{serverName}:{listing.path}</strong>? Press {pasteLabel}, or open another folder.</>}
                            </p>
                        </div>}

                    {!server &&
                        <p className={'stat-detail'}>
                            {serverIp ? `${serverIp} isn't a saved server.` : 'Pick a server to browse its files.'}
                        </p>}

                    {server && !session &&
                        <div className={'flex-column gap-half'} style={{alignItems: 'flex-start'}}>
                            <p>Log in to {server.name || server.ipAddress} over SSH to browse its files.</p>
                            <button className={'btn-primary'} onClick={() => askLogin(server, path)}>Log in</button>
                        </div>}

                    {server && session && <>
                        <div className={'files-toolbar'}>
                            <button className={'btn-ghost button-small'} title={'Up a folder'}
                                    disabled={!shownPath || shownPath === '/'}
                                    onClick={() => go(serverIp, parentOf(shownPath))}>↑ Up</button>

                            {editingPath === null
                                ? <nav className={'files-crumbs'} aria-label={'Path'}
                                       onDoubleClick={() => setEditingPath(shownPath)}>
                                    <button type={'button'} className={'files-crumb'} onClick={() => go(serverIp, '/')}>/</button>
                                    {crumbs.map((crumb, i) => (
                                        <span key={crumb.path} className={'files-crumb-part'}>
                                            {i > 0 && <span className={'files-crumb-sep'}>/</span>}
                                            <button type={'button'} className={'files-crumb'}
                                                    aria-current={i === crumbs.length - 1 ? 'location' : undefined}
                                                    onClick={() => go(serverIp, crumb.path)}>{crumb.name}</button>
                                        </span>
                                    ))}
                                </nav>
                                : <form className={'files-path-form'} onSubmit={goToTyped}>
                                    <input value={editingPath} autoFocus spellCheck={false} autoCapitalize={'off'}
                                           aria-label={'Path'} placeholder={'/path/to/folder or ~/folder'}
                                           onChange={(e) => setEditingPath(e.target.value)}
                                           onKeyDown={(e) => { if (e.key === 'Escape') setEditingPath(null) }}/>
                                </form>}

                            <button className={'btn-ghost button-small'}
                                    onClick={() => setEditingPath(editingPath === null ? shownPath : null)}>
                                {editingPath === null ? 'Go to…' : 'Cancel'}
                            </button>
                            <button className={'btn-ghost button-small'} disabled={loading}
                                    onClick={() => { setNotice(''); setReloads(n => n + 1) }}>
                                {loading ? 'Loading…' : 'Refresh'}
                            </button>
                            {canWrite &&
                                <>
                                    <button className={'button-small'} disabled={!current || busy}
                                            title={'Upload files to this folder (or drag them onto the list)'}
                                            onClick={() => fileInput.current?.click()}>Upload</button>
                                    <input ref={fileInput} type={'file'} multiple hidden onChange={pickFiles}/>
                                </>}
                        </div>

                        <div className={'files-filters'}>
                            <input value={filter} placeholder={'Filter this folder'} aria-label={'Filter'}
                                   onChange={(e) => setFilter(e.target.value)}/>
                            {view !== 'list' &&
                                <div className={'flex gap-half'} style={{alignItems: 'center', flexShrink: 0}}>
                                    <select value={sort.key} aria-label={'Sort by'} className={'files-sort-select'}
                                            onChange={(e) => setSort(prev => ({...prev, key: e.target.value}))}>
                                        {COLUMNS.filter(c => !c.className).map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
                                    </select>
                                    <button type={'button'} className={'btn-ghost button-small'}
                                            title={sort.desc ? 'Descending' : 'Ascending'}
                                            onClick={() => setSort(prev => ({...prev, desc: !prev.desc}))}>
                                        {sort.desc ? '↓' : '↑'}
                                    </button>
                                </div>}
                            <div className={'files-views'} role={'group'} aria-label={'View'}>
                                {VIEWS.map(v => (
                                    <button key={v.key} type={'button'} title={v.title} aria-pressed={view === v.key}
                                            className={`btn-ghost button-small${view === v.key ? ' is-active' : ''}`}
                                            onClick={() => changeView(v.key)}>{v.label}</button>
                                ))}
                            </div>
                            <div className={'flex gap-half'} style={{alignItems: 'center', flexShrink: 0}}>
                                <Check checked={showHidden} label={'Show hidden files'} onChange={toggleHidden}/>
                                <span onClick={() => toggleHidden(!showHidden)}>Show hidden</span>
                            </div>
                        </div>

                        {canWrite && current && selected.size > 0 &&
                            <div className={'files-actions'}>
                                <div className={'files-actions-group'}>
                                    <span>{selected.size} selected</span>
                                    <button className={'button-small'} disabled={busy}
                                            title={'Copy, then open the folder (on any server) to paste into'}
                                            onClick={() => toClipboard('copy')}>Copy</button>
                                    <button className={'button-small'} disabled={busy}
                                            title={'Move: open the folder (on any server) to move into next'}
                                            onClick={() => toClipboard('move')}>Cut</button>
                                    <button className={'warning button-small'} disabled={busy}
                                            onClick={askDelete}>Delete</button>
                                    <button className={'btn-ghost button-small'} onClick={() => tickAll(false)}>Clear</button>
                                </div>
                                <p className={'stat-detail files-clipboard-hint'}>
                                    Copy or Cut, then open the folder you want {selected.size === 1 ? 'it' : 'them'} in, on this server or another, and press Paste here.
                                </p>
                            </div>}

                        {canWrite && current && !selected.size && !clipboard && !busy &&
                            <p className={'stat-detail files-hint'}>
                                {visible.length > 0 ? 'Tick items to copy, move or delete them. ' : ''}Drag files here or press Upload to add files to this folder.
                            </p>}

                        {error &&
                            <div className={'files-error flex gap-half space-between'}>
                                <p className={'auth-error'}>{error}</p>
                                {!session.sudo && /sudo/.test(error) &&
                                    <button className={'button-small'} onClick={() => askLogin(server, path, true)}>
                                        Log in with sudo
                                    </button>}
                            </div>}

                        {loading && !current && <span className={'skeleton'}/>}

                        {current && view !== 'list' &&
                            <div key={wanted} className={`files-grid files-grid-${view}`} role={'list'}
                                 aria-label={`Files in ${listing.path}`}>
                                {!visible.length &&
                                    <p className={'stat-detail files-empty'}>
                                        {needle ? 'Nothing here matches the filter.'
                                            : hiddenCount ? `Only hidden files here (${hiddenCount}).` : 'This folder is empty.'}
                                    </p>}
                                {visible.map(entry => {
                                    const full = joinPath(listing.path, entry.name)
                                    return (
                                        <div key={entry.name} role={'listitem'} tabIndex={0} title={entry.name}
                                             className={`files-tile${isFolder(entry) ? ' is-folder' : ''}${entry.name.startsWith('.') ? ' is-hidden' : ''}${selected.has(entry.name) ? ' is-selected' : ''}`}
                                             onClick={() => open(entry)}
                                             onKeyDown={(e) => {
                                                 if (e.key === 'Enter') open(entry)
                                                 else if (e.key === 'Delete' && canWrite && selected.size && !busy) askDelete()
                                             }}>
                                            {canWrite &&
                                                <span className={`files-tile-select${selected.size ? ' is-shown' : ''}`} onClick={(e) => e.stopPropagation()}>
                                                    <Check checked={selected.has(entry.name)} label={`Select ${entry.name}`}
                                                           onChange={(on) => tick(entry.name, on)}/>
                                                </span>}
                                            <Thumb entry={entry} path={full} thumbs={thumbs}/>
                                            <span className={'files-tile-name'}>{entry.name}</span>
                                            {(view === 'large' || view === 'xl') &&
                                                <span className={'stat-detail files-tile-meta'}>
                                                    {isFolder(entry) ? formatDate(entry.modified) : `${formatSize(entry.size)} · ${formatDate(entry.modified)}`}
                                                </span>}
                                        </div>
                                    )
                                })}
                            </div>}

                        {current && view === 'list' &&
                            <div className={`files-table${canWrite ? ' has-select' : ''}`} role={'table'} aria-label={`Files in ${listing.path}`}>
                                <div className={'files-row files-head'} role={'row'}>
                                    {canWrite &&
                                        <span className={'files-select'} role={'columnheader'}>
                                            <Check checked={allTicked} label={'Select everything shown'} onChange={tickAll}/>
                                        </span>}
                                    {COLUMNS.map(col => (
                                        <button key={col.key} type={'button'} role={'columnheader'}
                                                className={`files-sort ${col.className || ''}`}
                                                aria-sort={sort.key === col.key ? (sort.desc ? 'descending' : 'ascending') : 'none'}
                                                onClick={() => sortBy(col.key)}>
                                            {col.label}{sort.key === col.key ? (sort.desc ? ' ↓' : ' ↑') : ''}
                                        </button>
                                    ))}
                                </div>
                                {!visible.length &&
                                    <p className={'stat-detail files-empty'}>
                                        {needle ? 'Nothing here matches the filter.'
                                            : hiddenCount ? `Only hidden files here (${hiddenCount}).` : 'This folder is empty.'}
                                    </p>}
                                {visible.map(entry => (
                                    <div key={entry.name} role={'row'} tabIndex={0}
                                         className={`files-row${isFolder(entry) ? ' is-folder' : ''}${entry.name.startsWith('.') ? ' is-hidden' : ''}${selected.has(entry.name) ? ' is-selected' : ''}`}
                                         onClick={() => open(entry)}
                                         onKeyDown={(e) => {
                                                 if (e.key === 'Enter') open(entry)
                                                 else if (e.key === 'Delete' && canWrite && selected.size && !busy) askDelete()
                                             }}>
                                        {canWrite &&
                                            <span className={'files-select'} role={'cell'} onClick={(e) => e.stopPropagation()}>
                                                <Check checked={selected.has(entry.name)} label={`Select ${entry.name}`}
                                                       onChange={(on) => tick(entry.name, on)}/>
                                            </span>}
                                        <span className={'files-name'} role={'cell'}>
                                            <EntryIcon entry={entry}/>
                                            <span className={'files-name-text'}>{entry.name}</span>
                                            {entry.type === 'link' &&
                                                <span className={'stat-detail files-link'}>→ {entry.target}</span>}
                                        </span>
                                        <span role={'cell'} className={'files-num'}>{isFolder(entry) ? '—' : formatSize(entry.size)}</span>
                                        <span role={'cell'}>{formatDate(entry.modified)}</span>
                                        <span role={'cell'} className={'files-mono file-col-extra'}>{entry.mode}</span>
                                        <span role={'cell'} className={'file-col-extra'}>{entry.owner}</span>
                                    </div>
                                ))}
                            </div>}

                        {current &&
                            <p className={'stat-detail'}>
                                {folderCount} {folderCount === 1 ? 'folder' : 'folders'}, {visible.length - folderCount} {visible.length - folderCount === 1 ? 'file' : 'files'}
                                {hiddenCount ? ` · ${hiddenCount} hidden` : ''}
                                {listing.truncated ? ` · showing the first ${listing.entries.length} of ${listing.total}` : ''}
                            </p>}
                    </>}
                </div>
            </div>

            {deleting &&
                <ConfirmModal title={`Delete ${deleting.names.length === 1 ? deleting.names[0] : `${deleting.names.length} items`}?`}
                              confirmLabel={'Delete'} onCancel={() => setDeleting(null)} onConfirm={confirmDelete}>
                    <div className={'flex-column gap-half'}>
                        <p>
                            This permanently deletes {deleting.names.length === 1 ? 'it' : 'them'} from{' '}
                            <strong>{servers.find(s => s.ipAddress === deleting.ip)?.name || deleting.ip}:{deleting.dir}</strong>.
                            Folders are deleted with everything inside. It can't be undone.
                        </p>
                        {deleting.names.length > 1 &&
                            <ul className={'files-delete-list'}>
                                {deleting.names.slice(0, 8).map(n => <li key={n}>{n}</li>)}
                                {deleting.names.length > 8 && <li className={'stat-detail'}>and {deleting.names.length - 8} more</li>}
                            </ul>}
                    </div>
                </ConfirmModal>}

            {loginPrompt &&
                <LoginModal server={loginPrompt.server} initial={loginPrompt.initial} error={loginPrompt.error}
                            onCancel={() => setLoginPrompt(null)} onSubmit={submitLogin}/>}

            {viewing && session &&
                <FileViewer login={loginOf(serverIp, session)} files={viewing.files} startPath={viewing.path} thumbs={thumbs}
                            onClose={() => setViewing(null)}/>}
        </div>
    )
}
