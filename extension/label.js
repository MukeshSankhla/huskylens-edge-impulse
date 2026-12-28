/* label.js: labels objects with boxes, the way Studio's labeling queue does. */
import { describeError, el } from './studio.js';
import * as project from './project.js';
import { imageUrl, labelColour, onDark } from './samples.js';
import { $, emit, note, openPage, store } from './ui.js';

const SMALLEST = 100;                       // square pixels; Studio drops smaller boxes too
const ZOOM = { min: 50, max: 500, step: 25 };
const ICONS = {
    move: '<path d="M12 3v18M3 12h18M12 3 9 6M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3"/>',
    resize: '<path d="M5 5l14 14M5 11V5h6M19 13v6h-6"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5"/>',
    edit: '<path d="M4 20l1-4L16 5l3 3L8 19zM14 7l3 3"/>',
    eye: '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    hidden: '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM4 20 20 4"/>',
};
function icon(name) {
    const holder = document.createElement('template');
    holder.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;
    return holder.content.firstChild;
}

let items = [];                 // [{ id, saved }] that Previous and Next go through
let at = 0;
let inQueue = false;            // these images have no labels yet
let sample;                     // the open image, once loaded: { id, width, height }
let boxes = [];                 // [{ label, x, y, width, height, ai }] in pixels of the original image
let before = '';                // the boxes as last saved
let past = [], future = [];     // for undo and redo
let tracked;                    // the image labeled last, to follow its objects into the next one
let changed = false;            // something was saved, so the project must be read again
let working = false;
let run = 0;
let zoom = 100;
let panning = false;
let lastLabel = '';
const hidden = new Set();       // labels whose boxes are not shown
const ignored = new Set();      // labels whose suggested boxes are left out
const renamed = new Map();      // a suggestion's label -> the user's word for it

const say = (text, tone) => note('label-note', text, tone);
const kept = () => boxes.filter((b) => !(b.ai && ignored.has(b.label)));
const plain = (list) => list.map(({ label, x, y, width, height }) => ({ label, x, y, width, height }));
const unsaved = () => Boolean(sample) && JSON.stringify(plain(kept())) !== before;

// ---- Dialogs. The browser's own are switched off inside Studio.

// Each question is answered by the press itself. The dialog's "close" event comes a frame later, when the next question may be open.
let answer;
function reply(yes) {
    const done = answer, input = $('ask-input');
    answer = undefined;
    $('ask').close();
    done?.(yes ? (input.hidden ? true : input.value.trim() || undefined) : undefined);
}
/** Resolves to the text (or true, without a field), or undefined when cancelled. */
function ask({ title, text, ok, value, danger }) {
    const dialog = $('ask'), input = $('ask-input'), typed = value !== undefined;
    $('ask-title').textContent = title;
    $('ask-text').textContent = text;
    $('ask-ok').textContent = ok;
    $('ask-ok').classList.toggle('danger-fill', Boolean(danger));
    input.hidden = !typed;
    input.value = value ?? '';
    const names = [...new Set([...(store.state?.labels ?? []), ...boxes.map((b) => b.label)])];
    // Every label, whatever is in the field: a browser's own list would only show the ones that match it
    $('ask-labels').hidden = !typed || !names.length;
    $('ask-labels').replaceChildren(...names.map((n) => {
        const dot = el('span', { class: 'dot' });
        dot.style.background = labelColour(n);
        const pick = el('button', { type: 'button', ...(n === value ? { class: 'on' } : {}) }, dot, n);
        pick.addEventListener('click', () => {
            input.value = n;
            reply(true);
        });
        return pick;
    }));
    answer?.(undefined);
    if (!dialog.open) dialog.showModal();
    if (typed) input.select();
    return new Promise((resolve) => { answer = resolve; });
}
// The arrow keys go from the field into the list and through it
$('ask').addEventListener('keydown', (event) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key], list = [$('ask-input'), ...$('ask-labels').children];
    const from = list.indexOf(document.activeElement);
    if (!step || from < 0 || $('ask-labels').hidden) return;
    event.preventDefault();
    list[Math.min(list.length - 1, Math.max(0, from + step))].focus();
});
$('ask-form').addEventListener('submit', (event) => {
    event.preventDefault();
    reply(true);
});
$('ask-cancel').addEventListener('click', () => reply(false));
$('ask').addEventListener('cancel', () => reply(false));                    // the Escape key
$('ask').addEventListener('close', () => { if (!$('ask').open) answer?.(undefined); });

const leave = async () => !unsaved() || ask({ title: 'Unsaved changes', text: 'You have unsaved changes for this image. Are you sure you want to continue without saving?', ok: 'Yes' });

// ---- Opening images

function show() {
    openPage('data');
    $('gallery-card').hidden = true;
    $('labeler').hidden = false;
    $('suggest-box').hidden = !inQueue;
    tracked = undefined;
}
/** Opens one image. An image without labels brings the rest of the project's unlabeled ones with it. */
export async function openImage(id, labeled, neighbours) {
    if (!store.state?.boxes) throw new Error('Set the project to bounding boxes first: open Prepare project and press Prepare model.');
    const queue = labeled ? [] : await project.labelQueue(store.conn);
    inQueue = queue.includes(id);
    items = (inQueue ? queue : neighbours).map((i) => ({ id: i, saved: !inQueue }));
    at = items.findIndex((i) => i.id === id);
    show();
    await load();
}
/** Opens the first image without labels. */
export async function openFirstUnlabeled() {
    const [id] = await project.labelQueue(store.conn);
    if (id === undefined) emit('uploaded');
    else await openImage(id, false, []);
}

async function load() {
    const mine = ++run;
    const { id, saved } = items[at];
    sample = undefined;
    boxes = [];
    past = [];
    future = [];
    hidden.clear();
    ignored.clear();
    zoom = 100;
    pan(false);
    $('canvas').hidden = true;
    render();
    say('Loading the image…');
    try {
        const [info, url] = await Promise.all([project.sampleInfo(store.conn, id), imageUrl(id)]);
        const img = $('canvas-image');
        if (mine !== run) return;
        img.src = url;
        await img.decode();
        if (mine !== run) return;
        // Boxes are in pixels of the original image, which may be larger than this preview
        const { width, height } = info.imageDimensions ?? { width: img.naturalWidth, height: img.naturalHeight };
        sample = { id, width, height };
        boxes = plain(info.boundingBoxes ?? []);
        before = JSON.stringify(plain(boxes));
        $('label-name').textContent = inQueue ? `${info.filename} (${at + 1} of ${items.length})` : info.filename;
        $('canvas').hidden = false;
        say('');
        layout();
        render();
        if (inQueue && !saved) await suggest(mine);
    } catch (err) {
        if (mine === run) say(describeError(err), 'bad');
    }
}

/** Adds boxes from the chosen kind of label suggestion. */
async function suggest(mine) {
    const mode = $('suggest').value;
    if (mode === 'track' && !tracked) return;
    say(mode === 'track' ? 'Following the objects from the last image…' : 'Looking for objects…');
    try {
        const found = mode === 'track' ? await project.trackObjects(store.conn, tracked, sample.id) : await project.autolabel(store.conn, sample.id, mode);
        if (mine !== run) return;
        if (found.length) edit(() => boxes.push(...plain(found).map((b) => ({ ...inside(b), label: renamed.get(b.label) ?? b.label, ai: true }))));
        say(found.length || mode === 'track' ? '' : 'No objects found. Draw the boxes yourself.');
    } catch (err) {
        if (mine === run) say(`No label suggestions: ${describeError(err)}`, 'bad');
    }
}

async function go(step) {
    at += step;
    await load();
}
function close() {
    run++;
    sample = undefined;
    $('labeler').hidden = true;
    $('gallery-card').hidden = false;
    if (changed) {
        changed = false;
        emit('uploaded');
    }
    emit('page');
}

// ---- Changing boxes

/** Runs one change that can be undone. */
function edit(change) {
    past.push(structuredClone(boxes));
    future = [];
    change();
    render();
}
function restore(from, to) {
    if (!from.length) return;
    to.push(structuredClone(boxes));
    boxes = from.pop();
    render();
}
/** Keeps a box in the image, in whole pixels. */
function inside(b) {
    const x = Math.round(Math.min(Math.max(b.x, 0), sample.width - 1)), y = Math.round(Math.min(Math.max(b.y, 0), sample.height - 1));
    const right = Math.round(Math.min(b.x + b.width, sample.width)), bottom = Math.round(Math.min(b.y + b.height, sample.height));
    return { ...b, x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) };
}
function remove(box) {
    lastLabel = box.label;
    edit(() => boxes.splice(boxes.indexOf(box), 1));
}
async function relabel(box) {
    const label = await ask({ title: 'Enter new label', text: 'Enter a new label for this section', ok: 'Set label', value: box.label });
    if (!label || !boxes.includes(box)) return;
    lastLabel = label;
    edit(() => { boxes[boxes.indexOf(box)] = { ...box, label, ai: false }; });
}
async function relabelAll(old) {
    const label = await ask({ title: 'Enter new label', text: `Enter a new label for "${old}"`, ok: 'Set label', value: old });
    if (!label) return;
    lastLabel = label;
    renamed.set([...renamed].find(([, name]) => name === old)?.[0] ?? old, label);
    edit(() => { boxes = boxes.map((b) => (b.label === old ? { ...b, label, ai: false } : b)); });
}
async function removeAll(label) {
    const n = boxes.filter((b) => b.label === label).length;
    if (await ask({ title: 'Deleting objects', text: `Are you sure you want to delete all ${n} boxes with label '${label}'?`, ok: 'Yes, delete these boxes', danger: true })) {
        lastLabel = label;
        edit(() => { boxes = boxes.filter((b) => b.label !== label); });
    }
}

// ---- The picture

/** Fits the picture in the page at 100%, then applies the zoom. */
function layout() {
    if (!sample) return;
    const room = $('label-view').parentElement.clientWidth, ratio = sample.width / sample.height;
    const width = Math.min(room, innerHeight * 0.62 * ratio);
    Object.assign($('label-view').style, { width: `${width}px`, height: `${width / ratio}px` });
    Object.assign($('canvas').style, { width: `${width * zoom / 100}px`, height: `${width / ratio * zoom / 100}px` });
}
new ResizeObserver(() => { layout(); drawBoxes(); }).observe($('label-view').parentElement);

function setZoom(level) {
    const view = $('label-view');
    const middle = [(view.scrollLeft + view.clientWidth / 2) / $('canvas').clientWidth, (view.scrollTop + view.clientHeight / 2) / $('canvas').clientHeight];
    zoom = Math.min(ZOOM.max, Math.max(ZOOM.min, level));
    layout();
    view.scrollLeft = middle[0] * $('canvas').clientWidth - view.clientWidth / 2;
    view.scrollTop = middle[1] * $('canvas').clientHeight - view.clientHeight / 2;
    render();
}
function pan(on) {
    panning = on;
    $('canvas').classList.toggle('panning', on);
    $('tool-box').setAttribute('aria-pressed', !on);
    $('tool-pan').setAttribute('aria-pressed', on);
}
function focusOn(test) {
    [...$('canvas-boxes').children].forEach((node) => node.classList.toggle('muted', Boolean(test) && !test(boxes[node.dataset.box])));
}
const hover = (node, test) => {
    node.addEventListener('pointerenter', () => { if (!drag) focusOn(test); });
    node.addEventListener('pointerleave', () => { if (!drag) focusOn(); });
};
const place = (node, b) => Object.assign(node.style, {
    left: `${b.x / sample.width * 100}%`, top: `${b.y / sample.height * 100}%`, width: `${b.width / sample.width * 100}%`, height: `${b.height / sample.height * 100}%`,
});

function drawBoxes() {
    if (!sample) return $('canvas-boxes').replaceChildren();
    const scale = $('canvas').clientHeight / sample.height;
    $('canvas-boxes').replaceChildren(...boxes.flatMap((b, i) => {
        if (hidden.has(b.label) || (b.ai && ignored.has(b.label))) return [];
        const colour = labelColour(b.label), ink = onDark(colour) ? '#fff' : '#212529';
        // Handles that move or resize need the box's element, made below
        const handle = (type, title, act) => {
            const h = el('button', { type: 'button', class: `h-${type}`, title, 'aria-label': `${title}: ${b.label}` }, icon(type));
            Object.assign(h.style, { background: colour, color: ink });
            h.addEventListener(act ? 'click' : 'pointerdown', act ?? ((event) => grab(event, type, b, node)));
            hover(h, (other) => other === b);
            return h;
        };
        const name = el('button', { type: 'button', class: 'h-name', title: 'Change label' }, b.label);
        name.addEventListener('click', () => relabel(b));
        hover(name, (other) => other === b);
        const node = el('div', { class: b.ai ? 'lb ai' : 'lb', 'data-box': i });
        const tag = el('div', { class: 'h-label' }, name, handle('trash', 'Delete label', () => remove(b)));
        Object.assign(tag.style, { background: colour, color: ink });
        node.append(el('div', { class: 'h-top' }, handle('move', 'Move label'), tag), handle('resize', 'Resize label'));
        // Handles sit outside the box, unless the picture ends there
        node.classList.toggle('top-in', b.y * scale < 22);
        node.classList.toggle('bottom-in', (sample.height - b.y - b.height) * scale < 22);
        node.style.borderColor = colour;
        place(node, b);
        return [node];
    }));
    // The top row may be wider than its box: let it grow to the left where the picture ends
    const edge = $('canvas').getBoundingClientRect().right;
    for (const row of $('canvas-boxes').querySelectorAll('.h-top')) row.classList.toggle('from-right', row.getBoundingClientRect().right > edge);
}

// ---- The panel with labeled objects

function drawPanel() {
    const groups = Map.groupBy(boxes, (b) => b.label);
    const small = (name, title, act, tone = '') => {
        const b = el('button', { type: 'button', class: `ico ${tone}`, title, 'aria-label': title }, icon(name));
        b.addEventListener('click', act);
        return b;
    };
    $('objects').replaceChildren(...[...groups].map(([label, list]) => {
        const off = ignored.has(label), dot = el('span', { class: 'dot' });
        dot.style.background = labelColour(label);
        const head = el('div', { class: 'obj-head' }, dot, el('b', {}, label), el('span', { class: 'pill' }, String(list.filter((b) => !(off && b.ai)).length)),
            small(hidden.has(label) ? 'hidden' : 'eye', hidden.has(label) ? `Show ${label}` : `Hide ${label}`, () => {
                if (!hidden.delete(label)) hidden.add(label);
                render();
            }),
            small('edit', `Relabel all ${label}`, () => relabelAll(label)), small('trash', `Delete all ${label}`, () => removeAll(label), 'danger'));
        hover(head, (b) => b.label === label);
        const rows = list.map((b, n) => {
            const row = el('li', b.ai && off ? { class: 'off' } : {}, el('div', {}, `${label}_${n + 1}`, ...(b.ai ? [el('span', { class: 'tag' }, 'AI detected')] : []),
                el('small', {}, `x: ${b.x}, y: ${b.y}, w: ${b.width}, h: ${b.height}`)),
            small('edit', `Edit label of ${label}_${n + 1}`, () => relabel(b)), small('trash', `Delete ${label}_${n + 1}`, () => remove(b), 'danger'));
            hover(row, (other) => other === b);
            return row;
        });
        const parts = [head, el('ul', {}, ...rows)];
        if (list.some((b) => b.ai)) {
            const toggle = el('button', { type: 'button', class: 'link' }, off ? 'Include AI detected' : 'Ignore AI detected');
            toggle.addEventListener('click', () => {
                if (!ignored.delete(label)) ignored.add(label);
                render();
            });
            parts.push(toggle);
        }
        return el('div', { class: 'obj' }, ...parts);
    }));
    if (!boxes.length) $('objects').append(el('p', { class: 'small' }, sample ? 'Drag a box around an object to add a label.' : ''));
}

function render() {
    drawBoxes();
    drawPanel();
    const ready = Boolean(sample) && !working;
    const left = items.filter((i) => !i.saved).length;
    $('label-title').textContent = inQueue ? `Labeling queue (${left} unlabeled)` : `Image ${at + 1} of ${items.length}`;
    $('label-save').textContent = items[at]?.saved ? 'Update labels' : 'Save labels';
    $('label-save').disabled = $('label-delete').disabled = !ready;
    $('suggest').disabled = !ready || Boolean(items[at]?.saved);
    $('label-prev').disabled = working || at <= 0;
    $('label-next').disabled = working || at >= items.length - 1;
    $('tool-undo').disabled = !past.length;
    $('tool-redo').disabled = !future.length;
    $('tool-out').disabled = zoom <= ZOOM.min;
    $('tool-in').disabled = zoom >= ZOOM.max;
    $('tool-zoom').textContent = `${zoom}%`;
}

// ---- Mouse and touch

let drag;       // { move(event), end(event), cancel() }
const point = (event) => {
    const r = $('canvas').getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (event.clientX - r.left) / r.width)) * sample.width, y: Math.min(1, Math.max(0, (event.clientY - r.top) / r.height)) * sample.height };
};
function start(event, actions) {
    event.preventDefault();
    event.stopPropagation();
    $('canvas').setPointerCapture(event.pointerId);
    $('canvas').classList.remove('cross');
    drag = actions;
}
/** Moves or resizes a box by its handle. */
function grab(event, type, box, node) {
    if (event.button || panning || !sample || drag) return;
    const from = point(event);
    let now = box;
    start(event, {
        move(e) {
            const to = point(e), dx = to.x - from.x, dy = to.y - from.y;
            now = type === 'move'
                ? { ...box, x: Math.round(Math.min(Math.max(0, box.x + dx), sample.width - box.width)), y: Math.round(Math.min(Math.max(0, box.y + dy), sample.height - box.height)) }
                : inside({ ...box, width: Math.max(4, box.width + dx), height: Math.max(4, box.height + dy) });
            place(node, now);
        },
        end() {
            if (now === box) return;
            edit(() => { boxes[boxes.indexOf(box)] = { ...now, ai: false }; });
        },
        cancel: drawBoxes,
    });
}
$('canvas').addEventListener('pointerdown', (event) => {
    if (!sample || event.button || drag) return;
    if (panning) {
        const view = $('label-view'), from = [event.clientX + view.scrollLeft, event.clientY + view.scrollTop];
        return start(event, { move: (e) => { view.scrollLeft = from[0] - e.clientX; view.scrollTop = from[1] - e.clientY; }, end() {}, cancel() {} });
    }
    if (event.target.closest('.lb button')) return;
    const from = point(event), mine = run, fresh = el('div', { class: 'lb fresh' });
    let box = { x: from.x, y: from.y, width: 0, height: 0 };
    start(event, {
        move(e) {
            const to = point(e);
            box = { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), width: Math.abs(to.x - from.x), height: Math.abs(to.y - from.y) };
            place(fresh, box);
            if (!fresh.parentNode) $('canvas').append(fresh);
        },
        async end() {
            box = inside(box);
            if (box.width * box.height >= SMALLEST) {
                const label = await ask({ title: 'Enter label', text: 'Enter a label for this new section', ok: 'Set label', value: lastLabel });
                if (label && mine === run) {
                    lastLabel = label;
                    edit(() => boxes.push({ label, ...box }));
                }
            }
            fresh.remove();
        },
        cancel: () => fresh.remove(),
    });
});
$('canvas').addEventListener('pointermove', (event) => {
    if (drag) return drag.move(event);
    const r = $('canvas').getBoundingClientRect();
    $('canvas').classList.toggle('cross', !panning && event.pointerType !== 'touch' && !event.target.closest('.lb button'));
    $('cross-h').style.top = `${event.clientY - r.top}px`;
    $('cross-v').style.left = `${event.clientX - r.left}px`;
});
$('canvas').addEventListener('pointerleave', () => $('canvas').classList.remove('cross'));
function release(how, event) {
    const current = drag;
    drag = undefined;
    current?.[how](event);
}
$('canvas').addEventListener('pointerup', (event) => release('end', event));
$('canvas').addEventListener('pointercancel', () => release('cancel'));

// ---- Toolbar, with Studio's keyboard shortcuts

const undo = () => restore(past, future), redo = () => restore(future, past);
const zoomIn = () => setZoom(zoom + ZOOM.step), zoomOut = () => setZoom(zoom - ZOOM.step);
for (const [id, act] of Object.entries({ 'tool-box': () => pan(false), 'tool-pan': () => pan(true), 'tool-undo': undo, 'tool-redo': redo, 'tool-in': zoomIn, 'tool-out': zoomOut, 'tool-zoom': () => setZoom(100) })) {
    $(id).addEventListener('click', act);
}
document.addEventListener('keydown', (event) => {
    if (!sample || $('labeler').closest('[hidden]') || $('ask').open || event.altKey || event.target.closest?.('input, select, textarea')) return;
    const key = event.key.toLowerCase(), command = event.ctrlKey || event.metaKey;
    if (drag) return key === 'escape' ? release('cancel') : undefined;
    const act = command
        ? { z: event.shiftKey ? redo : undo, y: redo, '+': zoomIn, '=': zoomIn, '-': zoomOut, 0: () => setZoom(100) }[key]
        : { b: () => pan(false), d: () => pan(true) }[key];
    if (!act) return;
    event.preventDefault();
    act();
});

// ---- Buttons

async function press(work) {
    if (working) return;
    working = true;
    render();
    try {
        await work();
    } catch (err) {
        say(describeError(err), 'bad');
    } finally {
        working = false;
        render();
    }
}
$('label-save').addEventListener('click', () => press(async () => {
    const labels = plain(kept()), first = !items[at].saved;
    say(first ? 'Saving labels…' : 'Updating labels…');
    await project.saveBoxes(store.conn, sample.id, labels);
    before = JSON.stringify(labels);
    items[at].saved = changed = true;
    for (const { label } of labels) if (!store.state.labels.includes(label)) store.state.labels.push(label);
    if (!inQueue) return say(first ? 'Labels saved.' : 'Labels updated.', 'good');
    tracked = labels.length ? sample.id : undefined;
    if (items.every((i) => i.saved)) return close();
    if (at < items.length - 1) return go(1);
    say('Labels saved. Some images are still not labeled: press Previous to find them.', 'good');
}));
const turn = (step) => () => press(async () => {
    if (!await leave()) return;
    tracked = items[at].saved && boxes.length ? items[at].id : undefined;
    await go(step);
});
$('label-prev').addEventListener('click', turn(-1));
$('label-next').addEventListener('click', turn(1));
$('label-delete').addEventListener('click', () => press(async () => {
    if (!await ask({ title: 'Delete image', text: 'Are you sure you want to remove this image from your Edge Impulse project? This cannot be undone.', ok: 'Yes, remove', danger: true })) return;
    await project.removeSample(store.conn, sample.id);
    changed = true;
    items.splice(at, 1);
    tracked = undefined;
    if (!items.length) return close();
    at = Math.min(at, items.length - 1);
    await load();
}));
$('label-close').addEventListener('click', async () => { if (await leave()) close(); });
$('suggest').addEventListener('change', () => press(async () => {
    if (!sample || items[at].saved) return;
    if (boxes.some((b) => b.ai)) edit(() => { boxes = boxes.filter((b) => !b.ai); });
    await suggest(run);
}));
