# Carrier — frontend

Carrier is a dashboard for a home server rack. It shows the host's stats and keeps a list of saved servers and devices. From it you can wake devices on your network and run scripts on other machines. It is designed to work on a desktop browser, a phone, and a small wide screen mounted in the rack (1200×400).

This folder is the React web app. The backend that runs commands on the host is in [`apps/server`](../server). Carrier targets Linux hosts.

## Features

- **Home**: CPU, memory, disk and Docker container stats for the host, plus a grid of shortcut tiles.
  - **Customize** adds, removes and reorders tiles. Each user's tiles are kept in their browser; the shortcuts are listed in `src/scripts/home-shortcuts.js`, and only the ones a user's groups allow are offered.
  - **Discover**: scans the local network and saves the devices it finds, including their MAC addresses.
  - **Wake**:
    - Shows which saved devices are online.
    - Sends Wake-on-LAN packets.
    - Logs in to a device over SSH to check whether Wake-on-LAN is turned on, and turns it on (persistently) if not.
- **Servers**: lets you add saved servers, and rename, recategorize, ping and remove them.
  - **SSH** opens a live shell to the server in a new tab of the terminal drawer (xterm.js over a WebSocket at `/api/shell`). The password is only used to log in.
- **Scripts**:
  - Write and save shell scripts, then run them over SSH on a saved server you pick.
  - The output streams in live.
  - Scripts can use any interpreter through a `#!` line, and can run with sudo.
  - SSH passwords are only used for a single run and are never stored.
- **Files**:
  - Browse the folders on a saved server over SSH, with breadcrumbs, quick places (home, `/etc`, `/var/log`…), sorting, a filter and a hidden-files toggle.
  - Open text files (the first 1 MB) and images to view them, and download any file.
  - Read-only. You can log in with sudo to see root-only folders.
  - The SSH login is kept in memory only while the page is open.
- **Settings**: shows your account details. Admins also manage users and groups here (see below).
- **Updates**: when a new version is published, an update button appears in the navbar. Clicking it pulls and restarts both containers.
- **Terminal panel**: shows the raw output of everything Carrier runs, with a tab for each open SSH session.
- **Tour**: the first time an account signs in, a short walkthrough points out each part of the app. The backend remembers that it was seen (`onboardedAt` on the account), so it's shown once, not once per browser.
- **Help** (in the menu): take the tour again, and read the setup guides in `src/docs`.

## Users, groups and access

The first account created during setup is an admin. Admins can do the following in **Settings**:

- Create users, set their passwords, and delete them.
- Put users into groups.
- Choose which features each group can use, in a feature × group grid.

| Feature | Allows |
| --- | --- |
| Server stats | Host stats on Home |
| Discover devices | Network scan, saving devices |
| Wake devices | Wake-on-LAN packets, online status |
| Set up Wake-on-LAN | Checking or turning on Wake-on-LAN over SSH |
| Manage servers | Adding, pinging and removing saved servers |
| SSH to servers | Live SSH sessions in the terminal |
| Run scripts | Running saved scripts |
| Write scripts | Writing, saving and deleting scripts, and running unsaved ones |
| Browse files | Browsing, viewing and downloading files on saved servers |
| Install updates | Installing new versions |

How access works:

- The built-in **Admins** group always has every feature. Only admins can manage accounts or run raw shell commands.
- A user in several groups gets everything those groups allow.
- Changes apply immediately.
- Resetting a password signs that user out everywhere.
- Permissions are **enforced by the backend**. The frontend only hides what a user can't use. The browser never sends shell commands for normal features. It asks for a named action, such as `POST /api/action/wake`, and the backend builds the command after checking the user's groups.

## How it fits together

```
browser ──> frontend container (nginx) ──/api/*──> backend container ──> host shell / SSH
```

- The frontend calls the backend at `/api` on the same address that served the page:
  - In Docker, nginx proxies `/api/*` to the `backend` container (`docker/nginx.conf`).
  - In development, Vite does the same (`vite.config.js`).
- Because the frontend never needs to know the backend's address, more than one copy can run side by side on different ports.
- Command output is streamed back as plain text, ending with `[exit code: N]`.
- Signing in returns a token, which is stored in `localStorage` (`carrier-token`) and sent as a Bearer header.

## Development

You need Node 22 or later. Run `npm install` once in the repo root, then in this folder:

```sh
npm run dev        # http://localhost:4455
npm run lint
npm run build      # outputs to dist/
```

By default, the dev server forwards `/api` to a backend running on your own machine, at `hostIp:backendPort` from `config.json` (`localhost:4456`). To use a different backend:

```sh
CARRIER_BACKEND=http://<host>:<port> npm run dev
```

To keep a personal setting, put `CARRIER_BACKEND=...` in `.env.local` instead (gitignored).

The version shown in the navbar comes from `package.json`.

## Docker image

`Dockerfile` builds the app with Node and serves `dist/` with nginx on port 80, using `docker/nginx.conf`. That config:

- proxies `/api/` to `http://backend:4456`, with streaming responses passed through unbuffered;
- serves the single-page app for unknown paths;
- never caches `index.html`, so updates show up straight away.

```sh
# from the repo root
docker build -f apps/web/Dockerfile -t carrier-frontend .
```

The frontend container expects a backend container named `backend` on the same Docker network.

## Project layout

```
src/
  App.jsx                 sign-in check, routes, terminal panel
  constants/              navbar, logo, update notice
  pages/                  home, servers, scripts, files, settings, user-admin, wake-screen, login
  scripts/
    api.js                fetch wrapper, auth, runAction()
    access.js             feature keys and can(user, ...features)
    admin-scripts.js      users and groups API (admins)
    saved-scripts.js      scripts API
    file-scripts.js       file browsing API
    server-scripts.js     server actions
    wol-scripts.js        Wake-on-LAN actions
    database-scripts.js   key-value storage (/store)
    update-scripts.js     update status / apply
    processors/           parsers that turn command output into results
  styles/                 global, navbar, spacing and indicator styles
docker/nginx.conf         production web server and /api proxy
```

The colours are CSS variables in `src/index.css`. The accent is `--accent: #FFBF00`.
