/* data.js: Data acquisition. Photos from the camera, live capture, and uploads to the project. */
import { el, ingestionFetch } from './studio.js';
import { $, bus, busy, emit, fail, helper, isOpen, LiveView, note, onClick, plural, query, send, sleep, store } from './ui.js';
import { activity, check, device, liveProblem, liveReady, needLive } from './device.js';

const PAGE_SIZE = 24;
let photos = [];            // the gallery, newest first. The helper keeps a copy of every camera photo on this PC.
let shown = PAGE_SIZE;
const chosen = new Set();
const uploaded = new Set();
const sending = new Set();
const urls = new Map();     // photo name -> blob URL
const dark = new Set();
const memoryKey = () => `uploaded-${store.conn.projectId}`;

function rememberUploads() {
    try {
        localStorage.setItem(memoryKey(), JSON.stringify([...uploaded].slice(-2000)));
    } catch { /* storage can be off; uploads still work */ }
}

/** Loads the gallery from this PC. The camera is asked when the gallery opens. */
export async function startData() {
    try {
        for (const name of JSON.parse(localStorage.getItem(memoryKey())) ?? []) uploaded.add(name);
    } catch { /* same */ }
    setPhotos((await helper('photos')).photos, false);
}

// ---- Upload

/** Uploads one picture to the project. Returns an error message, or '' when it was stored. */
async function uploadPhoto(blob, name) {
    const body = new FormData();
    body.append('data', blob, name);
    const res = await ingestionFetch(store.conn, `/api/${$('split').value}/files`, { method: 'POST', body });
    const outcome = JSON.parse(await res.text()).files?.[0];
    // A 200 doesn't mean the file was stored
    const error = outcome && !outcome.success ? outcome.error || 'unknown error' : '';
    return /already exists|duplicate/i.test(error) ? '' : error;
}
const splitName = () => ({ split: 'the project (auto split)', training: 'the training set', testing: 'the test set' })[$('split').value];

async function uploadChosen() {
    const names = photos.filter((n) => chosen.has(n) && !uploaded.has(n));
    const target = splitName();
    const failed = [];
    $('upload-bar').hidden = false;
    $('split').disabled = true;
    try {
        for (const [i, name] of names.entries()) {
            $('upload-bar').value = 100 * i / names.length;
            note('gallery-note', `Uploading ${i + 1} of ${names.length} to ${target}…`);
            sending.add(name);
            redraw(name);
            try {
                const error = await uploadPhoto(await (await helper(`photos/${encodeURIComponent(name)}`)).blob(), name);
                if (error) {
                    failed.push(`${name}: ${error}`);
                } else {
                    uploaded.add(name);
                    chosen.delete(name);
                    rememberUploads();
                }
            } finally {
                sending.delete(name);
                redraw(name);
            }
        }
    } finally {
        $('upload-bar').hidden = true;
        $('split').disabled = false;
        emit('uploaded');
    }
    const ok = names.length - failed.length;
    note('gallery-note', failed.length ? `Uploaded ${ok}. Not uploaded: ${failed.join('; ')}`
        : `Added ${plural(ok)} to ${target}. Next, click them in the project gallery to draw their boxes.`, failed.length ? 'bad' : 'good');
}

// ---- Gallery

async function photoUrl(name) {
    if (!urls.has(name)) {
        const blob = await (await helper(`photos/${encodeURIComponent(name)}`)).blob();
        if (await isDark(blob)) dark.add(name);
        urls.set(name, URL.createObjectURL(blob));
    }
    return urls.get(name);
}

async function isDark(blob) {
    try {
        const bitmap = await createImageBitmap(blob, { resizeWidth: 16, resizeHeight: 9 });
        const context = new OffscreenCanvas(16, 9).getContext('2d');
        context.drawImage(bitmap, 0, 0);
        const { data } = context.getImageData(0, 0, 16, 9);
        return data.reduce((sum, v, i) => sum + (i % 4 === 3 ? 0 : v), 0) / (16 * 9 * 3) < 20;
    } catch {
        return false;
    }
}

const FILTERS = { all: () => true, new: (n) => !uploaded.has(n), sent: (n) => uploaded.has(n) };
const visible = () => photos.filter(FILTERS[$('filter').value]);
const badge = () => el('span', { class: 'badge', 'aria-hidden': 'true' }, '✓');

function tile(name) {
    const sent = uploaded.has(name);
    const box = el('input', { type: 'checkbox', value: name, 'aria-label': `Select ${name}` });
    box.checked = chosen.has(name);
    const img = el('img', { alt: '' });
    const open = el('button', { type: 'button', class: 'open', 'aria-label': `View ${name}` }, img);
    open.addEventListener('click', () => view(name));
    const item = el('li', { 'data-name': name, class: `${sent ? 'sent' : ''} ${sending.has(name) ? 'sending' : ''}` }, box, open, el('span', {}, name));
    if (sent) item.append(badge(), el('em', {}, 'Uploaded'));
    photoUrl(name).then((url) => {
        img.src = url;
        if (dark.has(name) && !sent) item.append(el('em', {}, 'Very dark'));
    }).catch(() => item.append(el('em', {}, 'Could not be read')));
    return item;
}

/** Updates one tile, so the rest of the gallery doesn't flicker during uploads. */
function redraw(name) {
    [...$('photos').children].find((li) => li.dataset.name === name)?.replaceWith(tile(name));
    updateSelection();
}

function drawPhotos() {
    const list = visible();
    $('gallery-count').textContent = photos.length;
    $('gallery-empty').hidden = list.length > 0;
    $('gallery-empty').textContent = photos.length ? 'No photos match this filter.'
        : 'No photos yet. Take some with the camera, or use Capture live.';
    $('photos').replaceChildren(...list.slice(0, shown).map(tile));
    $('more').hidden = list.length <= shown;
    $('more').textContent = `Show more (${list.length - shown} hidden)`;
    updateSelection();
}

function updateSelection() {
    const toSend = [...chosen].filter((n) => !uploaded.has(n)).length;
    $('upload').disabled = toSend === 0 || sending.size > 0;
    $('upload').textContent = toSend ? `Upload ${toSend}` : 'Upload';
    $('delete').disabled = chosen.size === 0 || sending.size > 0;
    $('delete').textContent = chosen.size ? `Delete ${chosen.size}` : 'Delete';
    askDelete([]);           // a changed selection needs a new confirmation
}

/** Shows this list of photos. With `select`, new ones start selected for upload. */
function setPhotos(names, select = true) {
    const known = new Set(photos);
    if (select) for (const name of names) if (!known.has(name) && !uploaded.has(name)) chosen.add(name);
    photos = names;
    for (const name of [...chosen]) if (!names.includes(name)) chosen.delete(name);
    for (const [name, url] of [...urls]) {
        if (names.includes(name)) continue;
        URL.revokeObjectURL(url);
        urls.delete(name);
        dark.delete(name);
    }
    drawPhotos();
}

let syncing = false;
let syncedWith;             // the connection the gallery was last refreshed over
/** Fetches photos from the camera that aren't in the gallery yet. */
async function sync(again = false) {
    if (syncing) return;
    const via = device.mode;
    if (!device[via].connected) throw new Error('The camera is not connected. Showing the copies on this PC.');
    syncing = true;
    activity.add('sync');
    const before = new Set(photos);
    try {
        note('gallery-note', 'Getting new photos from the camera…');
        const { photos: names, skipped } = await send(`photos?${query({ via, again: again ? 1 : 0 })}`);
        syncedWith = via;
        const added = names.filter((n) => !before.has(n)).length;
        setPhotos(names);
        $('load-deleted').hidden = !skipped;
        $('load-deleted').textContent = `Bring back ${plural(skipped)} deleted earlier`;
        note('gallery-note', added ? `${plural(added)} copied from the camera.` : 'The gallery is up to date.', 'good');
    } finally {
        syncing = false;
        activity.delete('sync');
    }
}

// Large view and delete

let viewing;
async function view(name) {
    const list = visible();
    viewing = name;
    $('viewer').hidden = !name;
    if (!name) return;
    const at = list.indexOf(name);
    $('viewer-name').textContent = `${name} (${at + 1} of ${list.length})`;
    $('viewer-prev').disabled = at <= 0;
    $('viewer-next').disabled = at >= list.length - 1;
    $('viewer').scrollIntoView({ block: 'nearest' });
    try {
        const url = await photoUrl(name);
        if (viewing === name) $('viewer-photo').src = url;
    } catch (err) {
        fail('gallery-note', err);
    }
}
function step(by) {
    const list = visible();
    view(list[list.indexOf(viewing) + by]);
}

let deleting = [];
function askDelete(names) {
    deleting = names;
    $('confirm').hidden = names.length === 0;
    if (!names.length) return;
    const box = $('delete-camera');
    const offer = () => {
        box.disabled = !device.usb.connected;
        box.checked = Boolean(device.usb.connected);
        $('delete-camera-text').textContent = device.usb.connected ? "Also delete from the camera. That part can't be undone."
            : 'To delete from the camera too, connect it by USB. It has no way to delete over WiFi.';
    };
    offer();
    if (device.mode !== 'usb') check('usb').then(offer);     // the cable may be plugged in during WiFi use
    const [what, moves] = names.length === 1 ? [names[0], 'The copy on this PC moves'] : [plural(names.length), 'The copies on this PC move'];
    $('confirm-text').textContent = `Delete ${what}? ${moves} to the Recycle Bin. Photos already uploaded to Edge Impulse stay there.`;
    $('confirm-delete').textContent = `Delete ${plural(names.length)}`;
    $('confirm').scrollIntoView({ block: 'nearest' });
    $('confirm-cancel').focus({ preventScroll: true });
}

async function deletePhotos() {
    const names = deleting;
    const camera = $('delete-camera').checked;
    // The photo to show next, if the one being viewed goes
    const list = visible();
    const next = viewing && names.includes(viewing)
        ? list.slice(list.indexOf(viewing)).find((n) => !names.includes(n)) ?? list.findLast((n) => !names.includes(n)) : viewing;
    note('gallery-note', camera ? 'Deleting from the camera and this PC…' : 'Deleting…');
    const result = await send('photos/delete', JSON.stringify({ photos: names, camera }));
    setPhotos(result.photos, false);
    view(next);
    note('gallery-note', camera ? `Deleted ${plural(result.camera_deleted)} from the camera and moved ${plural(result.deleted)} on this PC to the Recycle Bin.`
        : `Moved ${plural(result.deleted)} on this PC to the Recycle Bin.`, 'good');
    check();
}

// ---- Capture live

const toProject = () => document.querySelector('[name="target"]:checked').value === 'project';
// Direct uploads show and use pictures without the camera's own boxes drawn on them
const frame = async () => (await helper(`preview?clean=${toProject() ? 1 : 0}`)).blob();
const live = new LiveView('preview', 'preview-empty', frame, (err) => {
    fail('live-note', err);
    activity.delete('live');
    check();
});

function updateLive() {
    if (isOpen('mode-live') && liveReady()) {
        $('preview-empty').textContent = 'Starting live view…';
        activity.add('live');
        live.start();
    } else {
        activity.delete('live');
        live.stop(liveReady() ? '' : liveProblem());
    }
    $('shoot').disabled = !liveReady();
}

/** Green check over the live view, and the photo with a check below it. */
function celebrate(url) {
    const { classList } = $('shutter');
    classList.remove('show');
    void $('shutter').offsetWidth;          // restarts the animation for quick series
    classList.add('show');
    $('recent').prepend(el('li', {}, el('img', { src: url, alt: 'Captured photo' }), badge()));
    if ($('recent').children.length > 12) $('recent').lastChild.remove();
}

const fileName = () => `huskylens_${new Date().toISOString().replace(/\D/g, '').slice(0, 17)}.jpg`;

let shooting = false;
async function shoot() {
    needLive();
    for (const id of ['count', 'gap']) if (!$(id).reportValidity()) return;
    const total = Number($('count').value);
    const gap = Number($('gap').value) * 1000;
    const direct = toProject();
    const fields = document.querySelectorAll('.controls input, .controls select, #split');
    const target = direct ? splitName() : 'the camera and the gallery';
    shooting = true;
    activity.add('shoot');
    $('shoot').textContent = 'Stop';
    $('shoot').disabled = false;
    for (const f of fields) f.disabled = true;
    let done = 0;
    let darkOnes = 0;
    try {
        while (shooting && done < total) {
            const started = Date.now();
            note('live-note', total > 1 ? `Capturing ${done + 1} of ${total}…` : 'Capturing…');
            if (direct) {
                const blob = await frame();
                const error = await uploadPhoto(blob, fileName());
                if (error) throw new Error(`Edge Impulse did not store the photo: ${error}`);
                if (await isDark(blob)) darkOnes++;
                celebrate(URL.createObjectURL(blob));
            } else {
                const { photo } = await send(`capture?${query({ size: $('size').value })}`);
                celebrate(await photoUrl(photo));
                if (dark.has(photo)) darkOnes++;
                setPhotos([photo, ...photos.filter((n) => n !== photo)]);
            }
            done++;
            while (shooting && done < total && Date.now() - started < gap) await sleep(100);
        }
        note('live-note', darkOnes ? `Saved ${plural(done)} to ${target}. ${darkOnes} very dark: check the lens cover and the light.`
            : `Saved ${plural(done)} to ${target}.`, darkOnes ? 'bad' : 'good');
    } finally {
        shooting = false;
        activity.delete('shoot');
        for (const f of fields) f.disabled = false;
        labelShoot();
        if (direct && done) emit('uploaded');
    }
}
function labelShoot() {
    const n = Number($('count').value);
    $('shoot').textContent = n > 1 ? `Capture ${n} photos` : 'Capture photo';
}

// ---- Wiring

$('shoot').addEventListener('click', async () => {
    if (shooting) {
        shooting = false;
        return;
    }
    await busy($('shoot'), 'live-note', shoot);
    updateLive();
});
$('count').addEventListener('input', labelShoot);
for (const radio of document.querySelectorAll('[name="target"]')) radio.addEventListener('change', () => { $('size-field').hidden = toProject(); });

function onChange() {
    updateLive();
    if (isOpen('mode-gallery') && device[device.mode].connected && syncedWith !== device.mode) sync().catch((err) => fail('gallery-note', err));
}
bus.addEventListener('page', onChange);
bus.addEventListener('device', onChange);

onClick('sync', 'gallery-note', () => sync());
onClick('load-deleted', 'gallery-note', () => sync(true));
$('photos').addEventListener('change', ({ target }) => {
    if (target.checked) chosen.add(target.value);
    else chosen.delete(target.value);
    updateSelection();
});
$('select-all').addEventListener('click', () => {
    for (const n of visible()) chosen.add(n);
    drawPhotos();
});
$('select-none').addEventListener('click', () => {
    chosen.clear();
    drawPhotos();
});
$('filter').addEventListener('change', () => {
    // Only ever act on photos that can be seen
    for (const n of [...chosen]) if (!visible().includes(n)) chosen.delete(n);
    shown = PAGE_SIZE;
    view();
    drawPhotos();
});
$('more').addEventListener('click', () => {
    shown += PAGE_SIZE;
    drawPhotos();
});
$('upload').addEventListener('click', async () => {
    await busy($('upload'), 'gallery-note', uploadChosen);
    updateSelection();
});
$('viewer-prev').addEventListener('click', () => step(-1));
$('viewer-next').addEventListener('click', () => step(1));
$('viewer-close').addEventListener('click', () => view());
$('viewer-delete').addEventListener('click', () => askDelete([viewing]));
$('delete').addEventListener('click', () => askDelete(photos.filter((n) => chosen.has(n))));
$('confirm-cancel').addEventListener('click', () => askDelete([]));
onClick('confirm-delete', 'gallery-note', deletePhotos);
