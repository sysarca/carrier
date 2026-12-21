<p align="center">
  <img src="apps/web/public/icon-512.png" alt="Carrier" width="120" height="120">
</p>

<h1 align="center">Carrier</h1>

<p align="center">
  <strong>The control panel for your home server rack.</strong><br>
  Watch the host, wake your machines, and run scripts on them, from one dashboard.
</p>

<p align="center">
  <img alt="Version" src="https://img.shields.io/github/package-json/v/sysarca/carrier?filename=apps%2Fweb%2Fpackage.json&label=version&color=5cbeff&labelColor=17171b">
  <img alt="Runs on Linux" src="https://img.shields.io/badge/runs%20on-Linux-5cbeff?labelColor=17171b">
  <img alt="Docker" src="https://img.shields.io/badge/ships%20as-Docker-5cbeff?labelColor=17171b">
  <a href="https://steadrig.com"><img alt="Racks from Steadrig" src="https://img.shields.io/badge/racks-steadrig.com-5cbeff?labelColor=17171b"></a>
</p>

---

## ⚡ Install in one line

On the Linux machine that should run Carrier:

```sh
curl -fsSL https://api.rackie.io/install-carrier.sh | bash
```

Then open `http://<server>:4455` and enter the **setup code** the installer prints. That first account is an admin. Run the same line again any time to update; your accounts and data are kept.

### 🐧 Supported Linux

Carrier runs on 64-bit Linux (x86-64 or ARM64) with **systemd** and Docker.

| | Distros |
| --- | --- |
| ✅ **One-line install** (installs Docker for you) | Ubuntu, Debian, Raspberry Pi OS (64-bit), Fedora, CentOS Stream, RHEL |
| 🐳 **Install Docker first, then run the line** | Arch Linux, Manjaro, openSUSE, Rocky Linux, AlmaLinux, Linux Mint, Pop!_OS and other systemd distros |
| ❌ **Not supported** | 32-bit systems (including 32-bit Raspberry Pi OS), distros without systemd (Alpine, Void, Gentoo with OpenRC), Windows and macOS |

The installer sets up Docker through [Docker's install script](https://get.docker.com), which covers the first row. On any other distro, install Docker with its package manager, then run the install line; it skips the Docker step when Docker is already there.

> 🗄️ **Want a rack that's ready to go?** [**Steadrig**](https://steadrig.com) sells pre-made server racks, built and ready for Carrier.

## ✨ What it does

| | |
| --- | --- |
| 📊 **Live host stats** | CPU, memory, disk and containers at a glance, refreshed as you watch. |
| 🔎 **Network discovery** | Finds the devices on your network and lets you save them as servers. |
| 🔌 **Wake-on-LAN** | Power up sleeping machines with one tap. |
| 🖥️ **SSH scripts & files** | Run saved scripts and browse files on any server, with output streamed live. |
| 👥 **Users & groups** | Give each person an account and choose what each group can use. |
| 🔄 **One-click updates** | Carrier tells you when a new version is out, shows what changed, and updates itself. |
| 📱 **Any screen** | Desktop, phone, and a dedicated layout for a 1200×400 rack-mounted display. |
| 🌗 **Dark & light** | Studio and Studio Light appearances. |

Full guides are built into the app under **Help**, and live in [`apps/web/src/docs`](apps/web/src/docs).

## 🧱 How it's built

This repo holds both halves of Carrier, as npm workspaces:

| Folder | |
| --- | --- |
| [`apps/web`](apps/web) | React/Vite frontend, published on port 4455 |
| [`apps/server`](apps/server) | Express backend, reachable only through the frontend ([details](apps/server/README.md)) |

## 🛠️ Development

You need Node 24. Install once, from the repo root:

```sh
npm install
```

| Command | |
| --- | --- |
| `npm run dev:server` | Backend on http://localhost:4456 |
| `npm run dev:web` | Frontend on http://localhost:4455 |
| `npm run build` | Build the frontend into `apps/web/dist` |
| `npm run lint` | Lint the frontend |

To use your local backend, start the frontend with `CARRIER_BACKEND=http://localhost:4456 npm run dev:web`. The backend targets Linux.

To add a dependency to one app: `npm install <package> --workspace apps/web`.

### Docker images

Both images build from the repo root:

```sh
docker build -f apps/web/Dockerfile -t carrier-frontend .
docker build -f apps/server/Dockerfile -t carrier-backend .
```

---

<p align="center">
  <sub>Need the hardware too? Pre-made server racks at <a href="https://steadrig.com">steadrig.com</a>.</sub>
</p>
