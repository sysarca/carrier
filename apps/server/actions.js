// Named commands the frontend can run on the host, each tied to a feature.
//
// The browser never sends shell text for these: it sends an action name and
// a few parameters, the backend builds the command here and checks the user's
// groups first (see access.js). Raw shell commands (/run) are admin-only.
//
// Every action's `permission` lists the features that allow it (any one is
// enough). null means any signed-in user. `targets(params)`, if there is one,
// says which servers it reaches ({ ips, macs }), checked against the servers
// the user's groups allow (access.deniedTarget). `env(params)`, if there is
// one, is extra environment the command runs with (SSHPASS, see sshEnv).

const { SSH_AUTH_OPTS } = require('./ssh-options');

class ActionError extends Error {
    constructor(message) {
        super(message);
        this.status = 400;
    }
}

// Wraps a value in single quotes for the shell.
function shellQuote(value) {
    return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`;
}

const IP_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const SSH_USER_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,31}$/;

function requireIp(value) {
    const ip = String(value ?? '').trim();
    if (!IP_RE.test(ip) || ip.split('.').some(part => Number(part) > 255)) {
        throw new ActionError('Not a valid IPv4 address');
    }
    return ip;
}

// "AA-BB-CC-DD-EE-FF", "aabb.ccdd.eeff", "aabbccddeeff" -> "aa:bb:cc:dd:ee:ff".
function requireMac(value) {
    const hex = String(value ?? '').replace(/[^0-9a-f]/gi, '').toLowerCase();
    if (hex.length !== 12 || /^0+$/.test(hex) || /^f+$/.test(hex)) {
        throw new ActionError('Not a valid MAC address');
    }
    return hex.match(/../g).join(':');
}

function requireSshLogin(params) {
    const user = String(params?.user ?? '').trim();
    if (!SSH_USER_RE.test(user)) throw new ActionError('Not a valid username');
    const password = String(params?.password ?? '');
    if (password.length > 256) throw new ActionError('Password is too long');
    return { user, password, ipAddress: requireIp(params?.ipAddress) };
}

// Runs `remoteCommand` on another machine over SSH with a password. The
// password is never in the command text, which ends up on a command line
// (nsenter ... sh -c <command>) where anyone on the host can read it: the
// caller runs the command with sshEnv(login) as its environment, and
// sshpass -e reads SSHPASS from there.
// With `passwordOnStdin`, it's also fed to the remote command's stdin (for sudo -S).
function sshCommand(login, remoteCommand, passwordOnStdin = false) {
    return `
echo ${shellQuote(`Connecting to ${login.user}@${login.ipAddress}...`)}
${sshExec(login, remoteCommand, passwordOnStdin)}
`;
}

// The same, without the "Connecting to..." line, for callers that parse the
// output (files.js). passwordOnStdin 'stream': the remote command gets this
// process's stdin, for sending it data (files.js writes the password itself).
// With sudo, printf is the shell's builtin, so the password isn't on a command
// line here either; on the other machine sudo -S reads it from stdin.
function sshExec({ user, ipAddress }, remoteCommand, passwordOnStdin = false) {
    const ssh = `sshpass -e ssh ${SSH_AUTH_OPTS.map(shellQuote).join(' ')} -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -o NumberOfPasswordPrompts=1 -o LogLevel=ERROR ${shellQuote(`${user}@${ipAddress}`)} ${shellQuote(remoteCommand)}`;
    return `
${passwordOnStdin === 'stream' ? ssh : passwordOnStdin ? `printf '%s\\n' "$SSHPASS" | ${ssh}` : `${ssh} </dev/null`}
`;
}

// The environment a command from sshCommand/sshExec runs with: SSHPASS for
// sshpass -e. Environments, unlike command lines, are only readable by the
// same user (root) and nobody else on the host.
function sshEnv({ password }) {
    return { SSHPASS: String(password ?? '') };
}

// ---------- scripts ----------

// CPU, memory, disk and container counts, as STATUS_* lines.
const SERVER_STATUS = `
    CPU=$(top -bn1 | grep "Cpu(s)" | awk '{print $2 + $4}')
    MEM_USED=$(free -m | awk '/^Mem:/ {print $3}')
    MEM_TOTAL=$(free -m | awk '/^Mem:/ {print $2}')
    DISK_PCT=$(df -h / | awk 'NR==2 {print $5}' | tr -d '%')
    CONTAINERS_RUNNING=$(docker ps -q | wc -l)
    CONTAINERS_TOTAL=$(docker ps -aq | wc -l)

    echo "STATUS_CPU=$CPU"
    echo "STATUS_MEM_USED=$MEM_USED"
    echo "STATUS_MEM_TOTAL=$MEM_TOTAL"
    echo "STATUS_DISK_PCT=$DISK_PCT"
    echo "STATUS_CONTAINERS_RUNNING=$CONTAINERS_RUNNING"
    echo "STATUS_CONTAINERS_TOTAL=$CONTAINERS_TOTAL"
    `;

// Finds devices on the server's local network (the /24 around the host's
// main IP). Uses nmap if it's installed, otherwise a parallel ping sweep.
// Devices that block ping still show up if they answered ARP, so the
// neighbour table is merged in too. Output lines (parsed by the frontend's
// processors/discoverProcessor.js):
//   DISCOVER_IFACE=eth0  DISCOVER_SELF=192.168.1.10  DISCOVER_SUBNET=192.168.1.0/24
//   DEVICE=<ip>|<mac>|<hostname>|<vendor>   (all but ip may be empty;
//   vendor only comes from nmap)
const DISCOVER = `
    IFACE=$(ip -4 route show default 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit }}')
    SELF=$(ip -4 -o addr show dev "$IFACE" 2>/dev/null | awk '{split($4, a, "/"); print a[1]; exit}')
    if [ -z "$SELF" ]; then echo "DISCOVER_ERROR=Could not find the server's network address"; exit 1; fi
    BASE=\${SELF%.*}
    echo "DISCOVER_IFACE=$IFACE"
    echo "DISCOVER_SELF=$SELF"
    echo "DISCOVER_SUBNET=$BASE.0/24"
    TMP=$(mktemp -d)
    if command -v nmap >/dev/null 2>&1; then
        echo "DISCOVER_METHOD=nmap"
        # "ip mac vendor" per host (mac/vendor only for hosts other than this one)
        nmap -sn -n "$BASE.0/24" 2>/dev/null | awk '
            /^Nmap scan report for/ { if (ip != "") print ip, mac, vendor; ip = $NF; mac = ""; vendor = "" }
            /^MAC Address:/ { mac = $3; vendor = $0; sub(/^[^(]*[(]/, "", vendor); sub(/[)]$/, "", vendor) }
            END { if (ip != "") print ip, mac, vendor }' > "$TMP/nmap"
        awk '{print $1}' "$TMP/nmap" > "$TMP/alive"
    else
        echo "DISCOVER_METHOD=ping"
        i=1
        while [ $i -le 254 ]; do
            ( ping -c 1 -W 1 "$BASE.$i" >/dev/null 2>&1 && echo "$BASE.$i" >> "$TMP/alive" ) &
            i=$((i + 1))
        done
        wait
    fi
    touch "$TMP/alive" "$TMP/nmap"
    ip -4 neigh show dev "$IFACE" 2>/dev/null | awk '$2 == "lladdr" && $NF != "FAILED" && $NF != "INCOMPLETE" {print $1, $3, $NF}' > "$TMP/neigh"
    { cat "$TMP/alive"; awk '$3 != "STALE" {print $1}' "$TMP/neigh"; echo "$SELF"; } | grep "^$BASE\\." | sort -u > "$TMP/ips"
    while read -r ip; do
        (
            mac=$(awk -v ip="$ip" '$1 == ip && $2 != "" {print $2; exit}' "$TMP/nmap" "$TMP/neigh")
            vendor=$(awk -v ip="$ip" '$1 == ip {$1 = ""; $2 = ""; sub(/^ +/, ""); print; exit}' "$TMP/nmap" | tr -d '|')
            if [ "$ip" = "$SELF" ]; then mac=$(cat "/sys/class/net/$IFACE/address" 2>/dev/null); fi
            name=$(timeout 2 getent hosts "$ip" 2>/dev/null | awk '{print $2; exit}')
            echo "DEVICE=$ip|$mac|$name|$vendor"
        ) &
    done < "$TMP/ips"
    wait
    rm -rf "$TMP"
    `;

// Builds the magic packet (6 x FF, then the MAC 16 times) and broadcasts it on
// UDP ports 9 and 7, to 255.255.255.255 and to the subnet's broadcast address.
const WAKE_PERL = String.raw`
my ($mac, $cidr) = @ARGV;
(my $hex = $mac) =~ s/[^0-9a-fA-F]//g;
length($hex) == 12 or die "WAKE_ERROR=Not a valid MAC address\n";
my $packet = (chr(255) x 6) . (pack("H12", $hex) x 16);
my @to = ("255.255.255.255");
if (defined $cidr && $cidr =~ m{^(\d+\.\d+\.\d+\.\d+)/(\d+)$} && $2 < 31) {
    my $mask = $2 ? (0xffffffff << (32 - $2)) & 0xffffffff : 0;
    push @to, inet_ntoa(pack("N", (unpack("N", inet_aton($1)) & $mask) | (~$mask & 0xffffffff)));
}
my $sock = IO::Socket::INET->new(Proto => "udp", Broadcast => 1) or die "WAKE_ERROR=Could not open a socket: $!\n";
my $sent = 0;
for my $addr (@to) {
    for my $port (9, 7) {
        $sent++ if send($sock, $packet, 0, sockaddr_in($port, inet_aton($addr)));
    }
}
$sent or die "WAKE_ERROR=Could not send the packet: $!\n";
print "WAKE_SENT=", join(",", @to), "\n";
`;

// Runs on a device (as root, or through sudo). MODE is "check" or "enable".
// Finds the wired card behind the default route (through a bridge or bond if
// there is one), then reports its Wake-on-LAN state:
//   WOL_HOST, WOL_IFACE, WOL_MAC, WOL_WIRELESS, WOL_ETHTOOL=missing,
//   WOL_SUPPORTS (e.g. pumbg), WOL_STATE (g = magic packet on, d = off),
//   WOL_PERSIST (nm | carrier | config | none), WOL_NOTE, WOL_ERROR
// "enable" installs ethtool if needed, runs `ethtool -s <card> wol g`, and
// makes it stick after a reboot with NetworkManager or a systemd unit.
const WOL_SCRIPT = String.raw`
IFACE=$(ip -4 route show default 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit }}')
if [ -z "$IFACE" ]; then
    IFACE=$(ip -o link show up 2>/dev/null | awk -F': ' '$2 != "lo" {sub(/@.*/, "", $2); print $2; exit}')
fi
if [ -z "$IFACE" ]; then echo "WOL_ERROR=Could not find this machine's network card"; exit 1; fi

PHYS=$IFACE
if [ -d "/sys/class/net/$IFACE/brif" ]; then
    for p in /sys/class/net/$IFACE/brif/*; do
        n=$(basename "$p")
        if [ -e "/sys/class/net/$n/device" ]; then PHYS=$n; break; fi
    done
elif [ -r "/sys/class/net/$IFACE/bonding/slaves" ]; then
    n=$(awk '{print $1}' "/sys/class/net/$IFACE/bonding/slaves")
    if [ -n "$n" ]; then PHYS=$n; fi
fi

find_ethtool() {
    ETHTOOL=$(command -v ethtool 2>/dev/null)
    for p in /usr/sbin/ethtool /sbin/ethtool; do
        if [ -z "$ETHTOOL" ] && [ -x "$p" ]; then ETHTOOL=$p; fi
    done
}

read_wol() {
    WOL_SUPPORTS=""
    WOL_STATE=""
    if [ -n "$ETHTOOL" ]; then
        OUT=$("$ETHTOOL" "$PHYS" 2>/dev/null)
        WOL_SUPPORTS=$(printf '%s\n' "$OUT" | awk -F': *' '/Supports Wake-on/ {print $2; exit}')
        WOL_STATE=$(printf '%s\n' "$OUT" | awk -F': *' '/^[[:space:]]*Wake-on/ {print $2; exit}')
    fi
}

nm_connection() {
    if command -v nmcli >/dev/null 2>&1; then
        nmcli -g GENERAL.CONNECTION device show "$PHYS" 2>/dev/null | head -n 1
    fi
}

persistence() {
    CON=$(nm_connection)
    if [ -n "$CON" ] && nmcli -g 802-3-ethernet.wake-on-lan connection show "$CON" 2>/dev/null | grep -q magic; then
        echo nm; return
    fi
    # outpost-wol: added before Outpost was renamed to Carrier
    if command -v systemctl >/dev/null 2>&1 && { systemctl is-enabled carrier-wol.service || systemctl is-enabled outpost-wol.service; } >/dev/null 2>&1; then
        echo carrier; return
    fi
    if grep -rqsE 'wakeonlan:[[:space:]]*(true|yes)' /etc/netplan 2>/dev/null \
        || grep -rqsE '^[[:space:]]*ethernet-wol[[:space:]]+g' /etc/network/interfaces /etc/network/interfaces.d 2>/dev/null \
        || grep -rqsiE '^[[:space:]]*WakeOnLan[[:space:]]*=.*magic' /etc/systemd/network 2>/dev/null; then
        echo config; return
    fi
    echo none
}

report() {
    read_wol
    echo "WOL_HOST=$(hostname)"
    echo "WOL_IFACE=$PHYS"
    echo "WOL_MAC=$(cat "/sys/class/net/$PHYS/address" 2>/dev/null)"
    if [ -d "/sys/class/net/$PHYS/wireless" ]; then echo "WOL_WIRELESS=1"; fi
    if [ -z "$ETHTOOL" ]; then echo "WOL_ETHTOOL=missing"; fi
    echo "WOL_SUPPORTS=$WOL_SUPPORTS"
    echo "WOL_STATE=$WOL_STATE"
    echo "WOL_PERSIST=$(persistence)"
}

find_ethtool

if [ "$MODE" = enable ]; then
    if [ -z "$ETHTOOL" ]; then
        echo "ethtool isn't installed, installing it..."
        if command -v apt-get >/dev/null 2>&1; then
            DEBIAN_FRONTEND=noninteractive apt-get install -y ethtool </dev/null >/dev/null 2>&1 \
                || { apt-get update </dev/null >/dev/null 2>&1; DEBIAN_FRONTEND=noninteractive apt-get install -y ethtool </dev/null; }
        elif command -v dnf >/dev/null 2>&1; then dnf install -y ethtool </dev/null
        elif command -v yum >/dev/null 2>&1; then yum install -y ethtool </dev/null
        elif command -v pacman >/dev/null 2>&1; then pacman -S --noconfirm --needed ethtool </dev/null
        elif command -v zypper >/dev/null 2>&1; then zypper -n install ethtool </dev/null
        elif command -v apk >/dev/null 2>&1; then apk add ethtool </dev/null
        fi
        find_ethtool
        if [ -z "$ETHTOOL" ]; then report; echo "WOL_ERROR=Could not install ethtool. Install it on this machine and try again."; exit 1; fi
    fi

    read_wol
    case "$WOL_SUPPORTS" in
        *g*) ;;
        *) report; echo "WOL_ERROR=This network card doesn't support Wake-on-LAN magic packets"; exit 1 ;;
    esac

    if ! "$ETHTOOL" -s "$PHYS" wol g; then
        report; echo "WOL_ERROR=ethtool could not turn Wake-on-LAN on for $PHYS"; exit 1
    fi
    echo "Turned Wake-on-LAN on for $PHYS"

    CON=$(nm_connection)
    if [ -n "$CON" ] && nmcli connection modify "$CON" 802-3-ethernet.wake-on-lan magic 2>/dev/null; then
        echo "Saved it in the NetworkManager connection \"$CON\" so it stays on after a reboot"
    elif command -v systemctl >/dev/null 2>&1 && [ -d /etc/systemd/system ]; then
        cat > /etc/systemd/system/carrier-wol.service <<EOF
[Unit]
Description=Turn on Wake-on-LAN for $PHYS (added by Carrier)
After=network.target

[Service]
Type=oneshot
ExecStart=$ETHTOOL -s $PHYS wol g

[Install]
WantedBy=multi-user.target
EOF
        if systemctl daemon-reload && systemctl enable carrier-wol.service >/dev/null 2>&1; then
            echo "Added carrier-wol.service so it stays on after a reboot"
            if [ -f /etc/systemd/system/outpost-wol.service ]; then
                systemctl disable outpost-wol.service >/dev/null 2>&1
                rm -f /etc/systemd/system/outpost-wol.service
            fi
        else
            echo "WOL_NOTE=Couldn't enable carrier-wol.service, so Wake-on-LAN may turn off after a reboot"
        fi
    else
        echo "WOL_NOTE=Couldn't make the setting permanent on this system, so it may turn off after a reboot"
    fi
fi

report
`;

// SSHes into the device and runs WOL_SCRIPT as root: directly if the user is
// root, otherwise through `sudo -S` with the same password fed on stdin.
function wolCommand(mode, params) {
    const login = requireSshLogin(params);
    const script = `MODE=${mode}\n${WOL_SCRIPT}`;
    const asRoot = `if [ "$(id -u)" -eq 0 ]; then sh -c ${shellQuote(script)}; else sudo -S -p '' sh -c ${shellQuote(script)}; fi`;
    return sshCommand(login, `sh -c ${shellQuote(asRoot)}`, true);
}

// ---------- actions ----------

const actions = {
    // `whoami`, then `hostname -I`: who commands run as, and the host's addresses.
    hostInfo: {
        permission: null,
        build: () => 'whoami\nhostname -I',
    },

    serverStatus: {
        permission: ['dashboard'],
        build: () => SERVER_STATUS,
    },

    ping: {
        permission: ['servers'],
        targets: (params) => ({ ips: [params?.ip] }),
        build: (params) => `ping -c 4 ${shellQuote(requireIp(params?.ip))}`,
    },

    // Checks a login to a saved server works.
    sshTest: {
        permission: ['ssh'],
        targets: (params) => ({ ips: [params?.ipAddress] }),
        build: (params) => sshCommand(requireSshLogin(params), 'echo "Connected to $(hostname) as $(whoami)"'),
        env: (params) => sshEnv(requireSshLogin(params)),
    },

    discover: {
        permission: ['discover'],
        build: () => DISCOVER,
    },

    // One line per IP: STATUS=<ip>|up|<mac> or STATUS=<ip>|down|<mac>. The MAC
    // comes from the server's neighbour table and may be empty.
    deviceStatus: {
        permission: ['wake', 'wol'],
        targets: (params) => ({ ips: Array.isArray(params?.ips) ? params.ips : [] }),
        build: (params) => {
            const ips = Array.isArray(params?.ips) ? params.ips : [];
            if (ips.length > 256) throw new ActionError('Too many addresses');
            const valid = ips.map(requireIp);
            if (!valid.length) return 'true';
            return `
for ip in ${valid.map(shellQuote).join(' ')}; do
    (
        if ping -c 1 -W 1 "$ip" >/dev/null 2>&1; then state=up; else state=down; fi
        mac=$(ip neigh show "$ip" 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "lladdr") { print $(i + 1); exit }}')
        echo "STATUS=$ip|$state|$mac"
    ) &
done
wait
`;
        },
    },

    wake: {
        permission: ['wake'],
        targets: (params) => ({ macs: [params?.mac] }),
        build: (params) => {
            const mac = requireMac(params?.mac);
            return `
IFACE=$(ip -4 route show default 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit }}')
CIDR=$(ip -4 -o addr show dev "$IFACE" 2>/dev/null | awk '{print $4; exit}')
echo "Sending a Wake-on-LAN packet to ${mac} from $IFACE"
perl -MIO::Socket::INET -MSocket -e ${shellQuote(WAKE_PERL)} ${shellQuote(mac)} "$CIDR"
`;
        },
    },

    wolCheck: {
        permission: ['wol'],
        targets: (params) => ({ ips: [params?.ipAddress] }),
        build: (params) => wolCommand('check', params),
        env: (params) => sshEnv(requireSshLogin(params)),
    },

    wolEnable: {
        permission: ['wol'],
        targets: (params) => ({ ips: [params?.ipAddress] }),
        build: (params) => wolCommand('enable', params),
        env: (params) => sshEnv(requireSshLogin(params)),
    },

    // Whether the CIFS/SMB mount helper is installed.
    mountCheck: {
        permission: ['mount'],
        build: () => 'which mount.cifs',
    },
};

module.exports = { actions, ActionError, shellQuote, requireSshLogin, sshCommand, sshExec, sshEnv };
