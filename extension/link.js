/* link.js: how the page reaches the helper on this PC.
 *
 * Served by the helper itself, the page just calls it. Served from a website, it tries http://localhost
 * directly. Browsers block that inside Studio's frame, so then the helper opens in a small window of its
 * own (helper/bridge.html), which passes requests on. The helper only accepts websites the user allowed.
 */
export const HELPER = 'http://localhost:8080';
export const hosted = !['localhost', '127.0.0.1'].includes(window.location.hostname);
const HEADERS = { 'X-HuskyLens': '1' };

let popup;
let port;                       // open connection to the helper window
let nextId = 0;
const waiting = new Map();      // request id -> { resolve, reject }
let direct = false;
let onChange = () => {};

export const linked = () => !hosted || direct || Boolean(port);

export function request(path, { method = 'GET', body } = {}) {
    if (!hosted) return fetch(`/helper/${path}`, { method, body, headers: HEADERS });
    if (port) {
        return new Promise((resolve, reject) => {
            waiting.set(++nextId, { resolve, reject });
            port.postMessage({ id: nextId, path, method, body });
        });
    }
    return fetch(`${HELPER}/helper/${path}`, { method, body, headers: HEADERS });
}

/** Starts looking for the helper. `changed` is called whenever it is found or lost. */
export async function startLink(changed) {
    if (!hosted) return changed();
    onChange = changed;
    window.addEventListener('message', (event) => {
        if (event.origin !== HELPER || !popup || event.source !== popup || event.data?.type !== 'hs-bridge-ready') return;
        const channel = new MessageChannel();
        channel.port1.onmessage = ({ data }) => receive(channel.port1, data);
        popup.postMessage({ type: 'hs-connect' }, HELPER, [channel.port2]);
    });
    setInterval(() => { if (port && popup.closed) lose(); }, 1000);
    try {
        direct = (await fetch(`${HELPER}/helper/hello`, { headers: HEADERS })).ok;
    } catch { /* not running, not allowed yet, or blocked by the browser */ }
    if (direct) onChange();
}

/** Must run in a click, or the browser blocks the window. */
export function openHelper() {
    popup = window.open(`${HELPER}/bridge.html`, 'huskylens-helper', 'popup,width=440,height=300');
    if (!popup) throw new Error('The browser blocked the helper window. Allow pop-ups for this page, then try again.');
}

function receive(from, data) {
    if (data.type === 'connected') {
        const before = linked();
        port = from;
        if (!before) onChange();
        return;
    }
    const call = waiting.get(data.id);
    waiting.delete(data.id);
    if (!call) return;
    if (data.failed) call.reject(new Error('The helper did not answer.'));
    else call.resolve(new Response(data.body, { status: data.status, headers: { 'Content-Type': data.type } }));
}

function lose() {
    port = undefined;
    for (const { reject } of waiting.values()) reject(new Error('The helper window was closed.'));
    waiting.clear();
    if (!direct) onChange();
}
