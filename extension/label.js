/* label.js: draws bounding boxes, for the labeling queue and for images that have boxes already. */
import { describeError, el } from './studio.js';
import * as project from './project.js';
import { boxElement, imageUrl } from './samples.js';
import { $, busy, emit, note, openPage, plural, store } from './ui.js';

const SMALLEST = 0.01;          // a shorter drag is a click
const limit = (v) => Math.min(1, Math.max(0, v));

let queue = [];                 // sample ids still to do, the open one first
let fromQueue = false;
let sample;                     // the open image, once loaded
let boxes = [];                 // [{ label, x, y, w, h }] as fractions of the picture
let selected = -1;
let dirty = false;
let saved = false;              // something was saved, so the project must be read again
let armed = false;              // Close was pressed once with unsaved boxes
let run = 0;

const say = (text, tone) => note('label-note', text, tone);

// ---- Opening images

/** Opens Data acquisition with the first image that has no boxes. */
export async function openQueue() {
    openPage('data');
    fromQueue = true;
    show();
    say('Loading the queue…');
    try {
        queue = await project.labelQueue(store.conn);
        await next();
    } catch (err) {
        say(describeError(err), 'bad');
    }
}
/** Changes the boxes of one image. */
export function editBoxes(id) {
    fromQueue = false;
    queue = [id];
    show();
    return next();
}

function show() {
    run++;
    sample = undefined;
    boxes = [];
    selected = -1;
    dirty = armed = false;
    $('gallery-card').hidden = true;
    $('labeler').hidden = false;
    $('label-skip').hidden = !fromQueue;
    $('label-save').textContent = fromQueue ? 'Save & next' : 'Save';
    $('label-title').textContent = fromQueue ? 'Labeling queue' : 'Edit boxes';
    $('canvas').hidden = true;
    draw();
}

async function next() {
    const mine = ++run;
    sample = undefined;
    boxes = [];
    selected = -1;
    dirty = armed = false;
    $('canvas').hidden = true;
    draw();
    if (!queue.length) {
        say(saved ? 'All images are labeled.' : 'No images are waiting for boxes.', 'good');
        return finish();
    }
    say('Loading the image…');
    try {
        const id = queue[0];
        const [info, url] = await Promise.all([project.sampleInfo(store.conn, id), imageUrl(id)]);
        if (mine !== run) return;
        const img = $('canvas-image');
        img.src = url;
        await img.decode();
        if (mine !== run) return;
        // Boxes are saved in pixels of the original image, which may be larger than this preview
        const { width, height } = info.imageDimensions ?? { width: img.naturalWidth, height: img.naturalHeight };
        sample = { id, name: info.filename, width, height };
        boxes = (info.boundingBoxes ?? []).map((b) => ({ label: b.label, x: b.x / width, y: b.y / height, w: b.width / width, h: b.height / height }));
        $('canvas').style.aspectRatio = `${width} / ${height}`;
        $('canvas').style.width = `min(100%, calc(62vh * ${width / height}))`;
        $('canvas').hidden = false;
        say('');
        draw();
    } catch (err) {
        if (mine === run) say(describeError(err), 'bad');
    }
}

/** Tells the other pages about the new boxes. */
function finish() {
    if (!saved) return;
    saved = false;
    emit('uploaded');
}

function close() {
    if (dirty && !armed) {
        armed = true;
        return say('The boxes of this image are not saved. Press Close again to leave them out.', 'bad');
    }
    run++;
    $('labeler').hidden = true;
    $('gallery-card').hidden = false;
    finish();
    emit('page');
}

// ---- Drawing

function drawBoxes() {
    $('canvas-boxes').replaceChildren(...boxes.map((b, i) => {
        const node = boxElement(b, b.label || 'No label');
        if (i === selected) {
            node.classList.add('on');
            for (const corner of ['nw', 'ne', 'sw', 'se']) node.append(el('i', { class: `corner ${corner}`, 'data-corner': corner }));
        }
        return node;
    }));
    [...$('box-list').children].forEach((li, i) => li.classList.toggle('on', i === selected));
}
function draw() {
    $('box-list').replaceChildren(...(boxes.length ? boxes.map((b, i) => {
        const input = el('input', { 'aria-label': `Label of box ${i + 1}`, list: 'label-names', maxlength: 60, placeholder: 'Label' });
        input.value = b.label;
        input.addEventListener('focus', () => { selected = i; drawBoxes(); });
        input.addEventListener('input', () => {
            b.label = input.value.trim();
            changed();
            drawBoxes();
        });
        const remove = el('button', { type: 'button', class: 'plain danger', 'aria-label': `Delete box ${i + 1}` }, 'Delete');
        remove.addEventListener('click', () => removeBox(i));
        return el('li', {}, input, remove);
    }) : [el('li', { class: 'small' }, sample ? 'No boxes yet. Drag over an object in the image.' : '')]));
    $('label-names').replaceChildren(...names().map((n) => el('option', { value: n })));
    $('label-name').textContent = sample?.name ?? '';
    $('label-left').textContent = fromQueue && queue.length ? `${plural(queue.length, 'image')} left` : '';
    $('label-save').disabled = $('label-skip').disabled = !sample;
    drawBoxes();
}
const names = () => [...new Set([...(store.state?.labels ?? []), ...boxes.map((b) => b.label), $('label-current').value.trim()])].filter(Boolean);

function changed() {
    dirty = true;
    armed = false;
    say('');
}
function removeBox(i) {
    boxes.splice(i, 1);
    selected = -1;
    changed();
    draw();
}

const point = (event) => {
    const r = $('canvas').getBoundingClientRect();
    return { x: limit((event.clientX - r.left) / r.width), y: limit((event.clientY - r.top) / r.height) };
};
/** The smallest box under a point, so a box inside another can be picked. */
function boxAt({ x, y }) {
    const hits = boxes.map((b, i) => ({ b, i })).filter(({ b }) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h);
    return hits.sort((a, c) => a.b.w * a.b.h - c.b.w * c.b.h)[0]?.i ?? -1;
}

let drag;       // { from: the fixed corner, box: the box being changed, before, fresh }
$('canvas').addEventListener('pointerdown', (event) => {
    if (!sample || event.button) return;
    event.preventDefault();
    if (document.activeElement !== document.body) document.activeElement.blur();
    const start = point(event);
    const corner = event.target.dataset?.corner;
    if (corner) {
        const box = boxes[selected];
        drag = { from: { x: corner.includes('w') ? box.x + box.w : box.x, y: corner.includes('n') ? box.y + box.h : box.y }, box, before: { ...box } };
    } else {
        drag = { from: start, fresh: true };
    }
    $('canvas').setPointerCapture(event.pointerId);
});
$('canvas').addEventListener('pointermove', (event) => {
    if (!drag) return;
    const { from } = drag;
    const to = point(event);
    const shape = { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), w: Math.abs(to.x - from.x), h: Math.abs(to.y - from.y) };
    if (!drag.box) {
        if (shape.w < SMALLEST || shape.h < SMALLEST) return;
        drag.box = { label: $('label-current').value.trim() };
        selected = boxes.push(drag.box) - 1;
    }
    Object.assign(drag.box, shape);
    drawBoxes();
});
function endDrag(cancel) {
    if (!drag) return;
    const { box, before, fresh } = drag;
    drag = undefined;
    if (!box) return;
    if (cancel || box.w < SMALLEST || box.h < SMALLEST) {
        if (fresh) boxes.splice(boxes.indexOf(box), 1);
        else Object.assign(box, before);
        if (fresh) selected = -1;
    } else {
        changed();
    }
    draw();
    if (fresh && !cancel && !box.label) $('box-list').lastElementChild?.querySelector('input')?.focus();
}
$('canvas').addEventListener('pointerup', (event) => {
    if (drag && !drag.box) {
        selected = boxAt(point(event));
        drag = undefined;
        return draw();
    }
    endDrag(false);
});
$('canvas').addEventListener('pointercancel', () => endDrag(true));
document.addEventListener('keydown', (event) => {
    if ($('labeler').closest('[hidden]') || !sample) return;
    if (event.key === 'Escape') endDrag(true);
    // In a text field these keys edit the text
    if (['Delete', 'Backspace'].includes(event.key) && selected >= 0 && !event.target.closest?.('input, textarea, select')) {
        event.preventDefault();
        removeBox(selected);
    }
});

// ---- Buttons

async function save() {
    if (boxes.some((b) => !b.label)) {
        const missing = boxes.findIndex((b) => !b.label);
        $('box-list').children[missing].querySelector('input').focus();
        throw new Error('Give every box a label.');
    }
    if (!boxes.length && !armed) {
        armed = true;
        throw new Error(`No boxes drawn. If this image shows none of your objects, press ${$('label-save').textContent} again.`);
    }
    const { id, width, height } = sample;
    const px = boxes.map((b) => {
        const x = Math.round(b.x * width), y = Math.round(b.y * height);
        return { label: b.label, x, y, width: Math.max(1, Math.min(width, Math.round((b.x + b.w) * width)) - x), height: Math.max(1, Math.min(height, Math.round((b.y + b.h) * height)) - y) };
    });
    await project.saveBoxes(store.conn, id, px);
    saved = true;
    dirty = false;
    // The next image most likely shows the same kind of object
    if (boxes.length) $('label-current').value = boxes.at(-1).label;
    for (const { label } of boxes) if (!store.state.labels.includes(label)) store.state.labels.push(label);
    if (!fromQueue) return close();
    queue.shift();
    await next();
}
/** Skipped images stay in the project's queue for later. */
async function skip() {
    queue.shift();
    await next();
}
async function pressed(id, work) {
    await busy($(id), 'label-note', work);
    $('label-save').disabled = $('label-skip').disabled = !sample;
}
$('label-save').addEventListener('click', () => pressed('label-save', save));
$('label-skip').addEventListener('click', () => pressed('label-skip', skip));
$('label-close').addEventListener('click', close);
$('open-labeling').addEventListener('click', openQueue);
