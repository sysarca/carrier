import {useState, useEffect, useRef, lazy, Suspense} from 'react'
import './styles/navbar-styles.css'
import './styles/global-styles.css'
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import './styles/theme-studio.css'
import Home from "./pages/home.jsx";
import {Navigate, Route, Routes, useLocation} from "react-router";
import Settings from "./pages/settings.jsx";
import {GroupsPage, UsersPage} from "./pages/user-admin.jsx";
import Servers from "./pages/servers.jsx";
import Scripts from "./pages/scripts.jsx";
import Help from "./pages/help.jsx";
import OnboardingTour from "./constants/onboarding-tour.jsx";
import Navbar from "./constants/navbar.jsx";
import HostRail from "./constants/host-rail.jsx";
import {fetchHostInfo, fetchServerStatus} from "./scripts/host-scripts.js";
import Login from "./pages/login.jsx";
import {getCurrentUser, markOnboarded, signOut, SIGNED_OUT_EVENT} from "./scripts/api.js";
import {load} from "./scripts/database-scripts.js";
import {can, canSeeServers} from "./scripts/access.js";
// xterm.js is only downloaded once an SSH session is opened.
const SshSession = lazy(() => import("./constants/ssh-session.jsx"))
// The 1U rack screen is only downloaded on one.
const RackView = lazy(() => import("./pages/rack-view.jsx"))

// A 1U rack-mount screen (built for 1424×280): very wide and very short.
// Phones in landscape are never this short and wide at once.
const RACK_QUERY = '(max-height: 320px) and (min-width: 1200px)'

// The rack view shows at /rack on any screen, and anywhere on a 1U screen.
function useRackMode() {
  const {pathname} = useLocation()
  const [rackScreen, setRackScreen] = useState(() => window.matchMedia(RACK_QUERY).matches)
  useEffect(() => {
    const query = window.matchMedia(RACK_QUERY)
    const onChange = (e) => setRackScreen(e.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, []);
  return rackScreen || pathname === '/rack' || pathname.startsWith('/rack/')
}

function App() {

  // undefined = still checking the saved session, null = signed out.
  // Otherwise { username, isAdmin, groups, permissions } from /auth/me.
  const [user, setUser] = useState(undefined)
  const rackMode = useRackMode()

  // Re-reads the account (e.g. after an admin changes groups).
  const refreshUser = () => getCurrentUser().then(setUser).catch(() => setUser(null))

  useEffect(() => {
    getCurrentUser()
      .then(setUser)
      .catch(() => setUser(null))

    const handleSignedOut = () => setUser(null)
    window.addEventListener(SIGNED_OUT_EVENT, handleSignedOut)
    return () => window.removeEventListener(SIGNED_OUT_EVENT, handleSignedOut)
  }, []);

  // The login page is usually left scrolled (on phones the keyboard pushes it
  // up), so close the keyboard and start the dashboard at the top.
  const signedIn = async () => {
    document.activeElement?.blur()
    await refreshUser()
    requestAnimationFrame(() => window.scrollTo(0, 0))
  }

  if (user === undefined) return null
  if (user === null) return <Login onSignedIn={signedIn}/>
  if (rackMode) return <Suspense fallback={null}><RackView user={user}/></Suspense>

  return <Dashboard user={user} refreshUser={refreshUser}/>
}

// Shown in place of a page the user's groups don't include.
function NoAccess() {
  return (
    <div className={'page'}>
      <div className={'card'}>
        <h2 className={'card-title'}>No access</h2>
        <p>Your account doesn't have access to this page. Ask an admin to add it to your group.</p>
      </div>
    </div>
  )
}

const TERMINAL_KEY = 'carrier-terminal-open'

function Dashboard({user, refreshUser}) {

  const terminalRef = useRef(null)

  const [hostIp, setHostIp] = useState('')
  const [userHostname, setUserHostname] = useState('')
  const [serverStatus, setServerStatus] = useState(null) // null = loading
  const [refreshing, setRefreshing] = useState(false)
  // Terminal entries: { id, text }. Each command gets its own entry, so output
  // from commands running at the same time never gets mixed together.
  const [terminalOutput, setTerminalOutput] = useState([])
  const nextTerminalId = useRef(0)

  function appendTerminal(text) {
    const id = nextTerminalId.current++
    setTerminalOutput(prev => [...prev, {id, text}])
    flagUnread()
    return id
  }
  const [components, setComponents] = useState([])

  // The walkthrough: shown once, the first time an account signs in (the
  // backend remembers it was seen), and again from the Help page.
  // Only an explicit false starts it, so an older backend never shows it on its own.
  const [touring, setTouring] = useState(user.onboarded === false)
  const onboardedRef = useRef(user.onboarded)

  function closeTour() {
    setTouring(false)
    if (onboardedRef.current) return
    onboardedRef.current = true
    markOnboarded().catch(err => console.error('Could not save that the tour was seen:', err))
  }

  // The terminal slides out over the page from the right. Open/closed is
  // remembered in this browser; the tab shows a dot for output that arrived
  // while it was closed.
  const [terminalOpen, setTerminalOpen] = useState(() => localStorage.getItem(TERMINAL_KEY) === '1')
  const [terminalUnread, setTerminalUnread] = useState(false)
  const terminalOpenRef = useRef(terminalOpen) // for output streaming in after a toggle

  function flagUnread() {
    if (!terminalOpenRef.current) setTerminalUnread(true)
  }

  function toggleTerminal(open = !terminalOpen) {
    setTerminalOpen(open)
    terminalOpenRef.current = open
    localStorage.setItem(TERMINAL_KEY, open ? '1' : '0')
    if (open) setTerminalUnread(false)
  }

  // Live SSH sessions, each a tab in the terminal drawer beside "Output".
  // {id, name, login, status, session}; `session` keeps the same identity
  // while status changes, so the connection isn't restarted.
  // activeTab: 'output' or a session id.
  const [shells, setShells] = useState([])
  const [activeTab, setActiveTab] = useState('output')
  const nextShellId = useRef(0)

  // Opens an SSH session to login {user, password, ipAddress} in a new tab.
  function openShell(name, login) {
    const id = `ssh-${nextShellId.current++}`
    setShells(prev => [...prev, {id, name, login, status: 'connecting', session: {id, name, login}}])
    setActiveTab(id)
    toggleTerminal(true)
  }

  function closeShell(id) {
    const index = shells.findIndex(s => s.id === id)
    const next = shells.filter(s => s.id !== id)
    setShells(next)
    if (activeTab === id) setActiveTab(next[Math.max(0, index - 1)]?.id || 'output')
  }

  const setShellStatus = (id, status) =>
    setShells(prev => prev.map(s => s.id === id && s.status !== status ? {...s, status} : s))

  const canSeeStats = can(user, 'dashboard')

  function loadAll() {
    // Without the "Server stats" feature, the stats aren't requested at all.
    const status = !canSeeStats ? Promise.resolve() : fetchServerStatus()
      .then(setServerStatus)
      .catch(e => {
        console.error('fetchServerStatus error', e)
        setServerStatus({online: false})
      })

    const host = fetchHostInfo()
      .then(({output, user, ip}) => {
        appendTerminal(output)
        setHostIp(ip)
        setUserHostname(`${user}@${ip}`)
      })
      .catch(e => console.error('fetchHostInfo error', e))

    return Promise.all([status, host])
  }

  function refresh() {
    setRefreshing(true)
    loadAll().finally(() => setRefreshing(false))
  }

  // Streams a /run response into the terminal panel as a new entry, and
  // returns the full output once the command finishes.
  async function handleTerminalOutput(response) {
    if (!response?.ok) {
      const message = `[request failed: HTTP ${response?.status ?? 'no response'}]`
      appendTerminal(message)
      return message
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let fullOutput = ''

    const id = appendTerminal('')

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = decoder.decode(value, { stream: true })
      fullOutput += chunk
      setTerminalOutput(prev => prev.map(entry => entry.id === id ? {...entry, text: entry.text + chunk} : entry))
      flagUnread()
    }

    return fullOutput
  }

  useEffect(() => {
    loadAll()
    load('components', [])
      .then(setComponents)
      .catch(err => {
        console.error(err)
        appendTerminal('Could not load saved servers.')
      })
  }, []);

  // Keep the terminal scrolled to the newest output.
  useEffect(() => {
    terminalRef.current?.scrollTo(0, terminalRef.current.scrollHeight)
  }, [terminalOutput])

  // Ctrl+` toggles the terminal; Esc closes it (unless a dialog is open).
  useEffect(() => {
    function onKey(e) {
      if (e.key === '`' && e.ctrlKey) {
        e.preventDefault()
        toggleTerminal()
      } else if (e.key === 'Escape' && terminalOpen && !document.querySelector('.modal, .tour')
          && !e.target.closest?.('.ssh-session')) { // Esc belongs to the SSH session (vim, less…)
        toggleTerminal(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }) // re-attached each render, so it sees the current state

  const shared = {user, components, setComponents, handleTerminalOutput, appendTerminal, openShell}

  return (
    <div className={'app-shell'}>
      <Navbar user={user} onSignOut={signOut} onRefresh={refresh} refreshing={refreshing}/>

      <main className={'workspace'}>
        {/*Page name, host IP and stats*/}
        <HostRail user={user} hostIp={hostIp} serverStatus={serverStatus}/>

        {/*Screens*/}
        <div className={'workspace-main'}>
          <Routes>
            <Route path="/" element={<Home {...shared}/>} />
            <Route path="/users" element={user.isAdmin ? <UsersPage user={user} refreshUser={refreshUser}/> : <NoAccess/>} />
            <Route path="/groups" element={user.isAdmin ? <GroupsPage refreshUser={refreshUser}/> : <NoAccess/>} />
            <Route path="/settings" element={<Settings user={user} onSignOut={signOut}/>} />
            <Route path="/help" element={<Help onStartTour={() => setTouring(true)}/>} />
            <Route path="/servers" element={canSeeServers(user) ? <Servers hostIp={hostIp} refreshUser={refreshUser} {...shared}/> : <NoAccess/>} />
            <Route path="/scripts" element={can(user, 'scripts', 'scriptsEdit') ? <Scripts {...shared}/> : <NoAccess/>} />
            {/* Files moved into Servers as the File explorer view. */}
            <Route path="/files" element={<FilesRedirect/>} />
          </Routes>
        </div>

      </main>

      {/*Terminal: a drawer over the page, with its tab on the screen edge*/}
      <div className={`terminal-drawer${terminalOpen ? ' is-open' : ''}${activeTab !== 'output' ? ' is-wide' : ''}`}>
        <button type={'button'} className={'terminal-tab'} onClick={() => toggleTerminal()}
                aria-expanded={terminalOpen} aria-controls={'terminal-panel'}
                title={`${terminalOpen ? 'Hide' : 'Show'} the terminal (Ctrl+\`)`}>
          <span className={'terminal-tab-icon'} aria-hidden={'true'}>{'>_'}</span>
          <span className={'terminal-tab-text'}>Terminal</span>
          {terminalUnread && <span className={'terminal-tab-dot'} aria-label={'New output'}/>}
        </button>
        <aside id={'terminal-panel'} className={'card terminal-panel'} aria-label={'Terminal'} inert={!terminalOpen}>
          <div className={'terminal-header'}>
            <div className={'terminal-tabs'} role={'tablist'}>
              <button type={'button'} role={'tab'} aria-selected={activeTab === 'output'}
                      className={`terminal-tabs-item${activeTab === 'output' ? ' is-active' : ''}`}
                      onClick={() => setActiveTab('output')}>
                <span className={'userHostName'}>{userHostname || 'output'}</span>
              </button>
              {shells.map(shell => (
                <div key={shell.id} role={'tab'} aria-selected={activeTab === shell.id}
                     className={`terminal-tabs-item is-shell${activeTab === shell.id ? ' is-active' : ''}`}>
                  <button type={'button'} className={'terminal-tabs-name'} onClick={() => setActiveTab(shell.id)}
                          title={`${shell.login.user}@${shell.login.ipAddress}`}>
                    <span className={`terminal-tabs-status is-${shell.status}`} aria-label={shell.status}/>
                    {shell.name}
                  </button>
                  <button type={'button'} className={'terminal-tabs-close'} onClick={() => closeShell(shell.id)}
                          aria-label={`Close the session to ${shell.name}`} title={'Close session'}>✕</button>
                </div>
              ))}
            </div>
            <div className={'flex gap-half'}>
              {activeTab === 'output' &&
                <button className={'btn-ghost button-small'} onClick={() => setTerminalOutput([])}>Clear</button>}
              <button className={'btn-ghost button-small'} onClick={() => toggleTerminal(false)} aria-label={'Hide the terminal'}>✕</button>
            </div>
          </div>
          <div ref={terminalRef} className={`terminalOutput${activeTab === 'output' ? '' : ' is-hidden'}`}>
            {terminalOutput.map(entry => (
              <pre key={entry.id}>{entry.text}</pre>
            ))}
          </div>
          {shells.length > 0 && <Suspense fallback={null}>
          {shells.map(shell => (
            <SshSession key={shell.id} session={shell.session}
                        active={terminalOpen && activeTab === shell.id}
                        onStatus={status => setShellStatus(shell.id, status)}/>
          ))}
          </Suspense>}
        </aside>
      </div>

      {touring && <OnboardingTour user={user} onClose={closeTour}/>}
    </div>
  )
}

// Old /files links (?server=&path=) open the File explorer on the Servers page.
function FilesRedirect() {
  const params = new URLSearchParams(useLocation().search)
  params.set('view', 'files')
  return <Navigate to={`/servers?${params}`} replace/>
}

export default App
