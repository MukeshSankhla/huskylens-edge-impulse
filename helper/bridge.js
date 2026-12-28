/* bridge.js: the helper's own small window. Passes requests from the extension's website to the helper.
 * Only websites the user allowed here can use it. */
const $ = (id) => document.getElementById(id);
const page = window.opener;
const api = (path, init) => fetch(`/helper/${path}`, { ...init, headers: { 'X-HuskyLens': '1' } });

async function relay(port, { id, path, method, body }) {
    try {
        const url = new URL(`/helper/${path}`, window.location.origin);
        // The list of allowed websites is changed in this window only
        if (url.origin !== window.location.origin || !url.pathname.startsWith('/helper/') || /^\/helper\/origins/.test(decodeURIComponent(url.pathname))) throw new Error('Not allowed');
        const res = await fetch(url, { method: method === 'POST' ? 'POST' : 'GET', body, headers: { 'X-HuskyLens': '1' } });
        const data = await res.arrayBuffer();
        port.postMessage({ id, status: res.status, type: res.headers.get('Content-Type') ?? '', body: data }, [data]);
    } catch {
        port.postMessage({ id, failed: true });
    }
}

function connect(port, origin) {
    port.onmessage = ({ data }) => relay(port, data);
    port.postMessage({ type: 'connected' });
    $('allow').hidden = true;
    $('text').textContent = 'Connected. Keep this window open while you use the camera. You can minimize it.';
    $('origin').textContent = origin;
}

window.addEventListener('message', async (event) => {
    if (event.source !== page || event.data?.type !== 'hs-connect' || !event.ports[0]) return;
    const { origin, ports: [port] } = event;
    const { origins } = await (await api('origins')).json();
    if (origins.includes(origin)) return connect(port, origin);
    $('text').textContent = 'This website wants to use your HuskyLens and the photos and models of this helper. Only allow it if you opened the extension there.';
    $('origin').textContent = origin;
    $('allow').hidden = false;
    $('allow').onclick = async () => {
        const res = await api(`origins?${new URLSearchParams({ origin })}`, { method: 'POST' });
        if (res.ok) connect(port, origin);
        else $('text').textContent = (await res.json()).error;
    };
});

if (page) page.postMessage({ type: 'hs-bridge-ready' }, '*');       // says nothing but "I am open"
else $('text').textContent = 'The helper is running. Open the HuskyLens extension in Edge Impulse Studio and press Connect helper.';
