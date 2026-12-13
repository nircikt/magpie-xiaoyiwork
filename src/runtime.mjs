// Host-injected transport. Magpie passes options.fetch; without this the plugin
// silently bypasses the host's proxy/sandbox. One plugin instance per host is
// the supported shape; every factory call resets it so tests cannot leak.
let impl = null
export function setFetch(fn) { impl = typeof fn === "function" ? fn : null }
export function getFetch() { return impl ?? globalThis.fetch }
export function resetFetch() { impl = null }
