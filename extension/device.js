/* device.js: the connection mode and camera status in the side panel. */
import { $, bus, busy, emit, helper, onSubmit, page, plural, query, send } from './ui.js';

const POLL_MS = 10000;
/** usb and wifi: { connected, photos, ... } as the helper reports them. */
export const device = { mode: 'usb', usb: {}, wifi: {} };
/** Set while pictures stream or are taken, so status checks don't get in the way. */
export const activity = new Set();

function show(state, title, text) {
    $('device-dot').className = `dot ${state}`;
    $('device-state').textContent = title;
    $('device-note').textContent = text;
}

function draw() {
    $('mode').value = device.mode;
    $('wifi-form').hidden = device.mode !== 'wifi';
    const { connected, photos, mcp, error } = device[device.mode];
    if (device.mode === 'usb') {
        if (connected) show('on', 'Connected', `${plural(photos)} on the camera. Live video needs WiFi.`);
        else show('off', 'Not connected', error ?? '');
    } else if (connected && mcp) show('on', 'Connected', `${plural(photos)} on the camera.`);
    else if (connected) show('part', 'Photos only', 'Live video is off. On the camera, open MCP Service and switch it on.');
    else show('off', 'Not connected', error ?? 'On the camera, open MCP Service, switch it on, and enter the address it shows.');
    for (const box of document.querySelectorAll('.need-wifi')) {
        box.hidden = liveReady();
        box.querySelector('button').onclick = () => setMode('wifi');
        box.querySelector('p').textContent = liveProblem();
        box.querySelector('button').hidden = device.mode === 'wifi';
    }
}

export const liveReady = () => device.mode === 'wifi' && Boolean(device.wifi.connected && device.wifi.mcp);
export function liveProblem() {
    if (device.mode !== 'wifi') return 'Live video needs WiFi. USB can only copy photos and models.';
    return device.wifi.connected ? 'Live video is off on the camera. Open MCP Service there and switch it on.'
        : 'Connect to the camera over WiFi in the side panel first.';
}
/** Makes sure the camera answers over WiFi, in either mode. Tries the address used last. */
export async function reachWifi() {
    if (!device.wifi.connected && $('address').value) await connect($('address').value);
    if (!device.wifi.connected) throw new Error('Choose WiFi in the side panel and connect to the camera first. The code only works for that camera.');
}
export function needLive() {
    if (!liveReady()) throw new Error(liveProblem());
}

const checking = {};        // mode -> the check that is running
/** Asks the helper about one connection and tells the pages when something changed. */
export function check(mode = device.mode) {
    checking[mode] ??= (async () => {
        const before = JSON.stringify(device);
        try {
            device[mode] = await helper(mode);
            if (mode === 'wifi' && !device.wifi.connected && device.wifi.address) {
                device.wifi.error = `No answer from ${device.wifi.address}. Check that the camera is on and on the same network.`;
            }
        } catch (err) {
            device[mode] = { connected: false, error: err.message };
        }
        draw();
        if (JSON.stringify(device) !== before) emit('device');
    })().finally(() => { delete checking[mode]; });
    return checking[mode];
}

async function connect(address) {
    show('', 'Connecting…', '');
    try {
        device.wifi = await send(`wifi?${query({ address })}`);
        $('address').value = device.wifi.address;
    } catch (err) {
        device.wifi = { connected: false, error: err.message };
    }
    draw();
    emit('device');
}

export async function setMode(mode) {
    device.mode = mode;
    try {
        localStorage.setItem('mode', mode);
    } catch { /* storage can be off */ }
    draw();
    emit('device');
    show('', 'Checking…', '');
    if (mode === 'wifi' && !device.wifi.connected && $('address').value) await connect($('address').value);
    else await check();
    draw();
}

$('mode').addEventListener('change', () => setMode($('mode').value));
onSubmit('wifi-form', 'device-note', () => connect($('address').value));
$('device-check').addEventListener('click', () => busy($('device-check'), 'device-note', () => setMode(device.mode)));

/** Starts with the last mode used, or the connection that works. */
export async function startDevice() {
    const wifi = await helper('wifi').catch((err) => ({ connected: false, error: err.message }));
    device.wifi = wifi;
    $('address').value = wifi.address ?? '';
    let saved;
    try {
        saved = localStorage.getItem('mode');
    } catch { /* same */ }
    if (saved) {
        await setMode(saved === 'wifi' ? 'wifi' : 'usb');
    } else {
        await check('usb');
        await setMode(!device.usb.connected && wifi.address ? 'wifi' : 'usb');
    }
    setInterval(() => {
        if (!document.hidden && !activity.size && page) check();
    }, POLL_MS);
}
bus.addEventListener('page', draw);
