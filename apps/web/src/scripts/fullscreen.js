// Enters or leaves fullscreen for the whole page (Safari still needs the
// webkit-prefixed calls). Used by the navbar and the 1U rack view.
export async function toggleFullscreen() {
    const el = document.documentElement
    try {
        if (!document.fullscreenElement && !document.webkitFullscreenElement) {
            if (el.requestFullscreen) await el.requestFullscreen()
            else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen()
        } else {
            if (document.exitFullscreen) await document.exitFullscreen()
            else if (document.webkitExitFullscreen) document.webkitExitFullscreen()
        }
    } catch (err) {
        console.error('Fullscreen failed:', err)
    }
}

// The element that's fullscreen now, or null.
export const fullscreenElement = () => document.fullscreenElement || document.webkitFullscreenElement || null

// Makes one element fullscreen. Does nothing where the browser can't (iPhones
// only allow it for videos), so callers should also fill the window with CSS.
export async function enterFullscreen(el) {
    try {
        if (el.requestFullscreen) await el.requestFullscreen()
        else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen()
    } catch (err) {
        console.error('Fullscreen failed:', err)
    }
}

export async function leaveFullscreen() {
    try {
        if (document.exitFullscreen) await document.exitFullscreen()
        else if (document.webkitExitFullscreen) document.webkitExitFullscreen()
    } catch (err) {
        console.error('Fullscreen failed:', err)
    }
}
