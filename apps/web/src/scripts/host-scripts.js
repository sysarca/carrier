import {executeOnTerminal} from "./server-scripts.js";

// The host's stats and address, shared by the main dashboard and the 1U view.

// Reads the whole streamed /run response as text.
async function readOutput(response) {
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return response.text()
}

export async function fetchServerStatus() {
    const output = await readOutput(await executeOnTerminal('serverStatus'))

    const lines = output.split('\n')
    const get = (key) => {
        const line = lines.find(l => l.startsWith(`${key}=`))
        return line ? line.split('=')[1]?.trim() : null
    }

    return {
        online: true,
        cpu: get('STATUS_CPU'),
        memUsed: get('STATUS_MEM_USED'),
        memTotal: get('STATUS_MEM_TOTAL'),
        diskPct: get('STATUS_DISK_PCT'),
        containersRunning: get('STATUS_CONTAINERS_RUNNING'),
        containersTotal: get('STATUS_CONTAINERS_TOTAL'),
    }
}

// `whoami` then `hostname -I`: the user the backend runs commands as, and
// the host's addresses (the first is the LAN one).
export async function fetchHostInfo() {
    const output = await readOutput(await executeOnTerminal('fetchHostIp'))
    const lines = output.split('\n')
    return {
        output,
        user: (lines[0] || '').trim(),
        ip: (lines[1] || '').trim().split(/\s+/)[0] || '',
    }
}

// Values come from shell output as strings; anything non-numeric becomes null.
export function toNumber(value) {
    if (value === null || value === undefined || value === '') return null
    const n = Number(value)
    return Number.isFinite(n) ? n : null
}

export const mbToGb = (mb) => (mb / 1024).toFixed(1)
