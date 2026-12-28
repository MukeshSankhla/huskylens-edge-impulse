/* samples.js: the project gallery. Images already in Edge Impulse, with their bounding boxes. */
import { el } from './studio.js';
import * as project from './project.js';
import { editBoxes } from './label.js';
import { $, bus, busy, emit, fail, isOpen, note, onClick, plural, showDate, store } from './ui.js';

const PAGE = 24;
// Studio's colours for boxes, including its fixed ones for labels named after a colour
const COLOURS = ['#e6194b', '#3cb44b', '#ffe119', '#4363d8', '#f58231', '#42d4f4', '#f032e6', '#fabed4', '#469990', '#dcbeff', '#9A6324', '#fffac8', '#800000', '#aaffc3'];
const NAMED = { red: '#e6194b', yellow: '#ffe119', blue: '#4363d8', green: '#3cb44b', orange: '#f58231', pink: '#fabed4' };
const given = new Map();
export function labelColour(label) {
    if (!label) return '#8898aa';
    if (!given.has(label)) given.set(label, NAMED[label.toLowerCase()] ?? COLOURS[given.size % COLOURS.length]);
    return given.get(label);
}
const onDark = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).reduce((sum, v, i) => sum + v * [0.299, 0.587, 0.114][i], 0) < 130;

/** One box. x, y, w and h are fractions of the picture. */
export function boxElement({ label, x, y, w, h }, text = label) {
    const colour = labelColour(label);
    const tag = el('span', {}, text);
    const box = el('div', { class: y < 0.08 ? 'bb low' : 'bb' }, tag);
    Object.assign(box.style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%`, borderColor: colour });
    Object.assign(tag.style, { background: colour, color: onDark(colour) ? '#fff' : '#212529' });
    return box;
}

const images = new Map();       // sample id -> promise of a blob URL
export function imageUrl(id) {
    if (!images.has(id)) {
        images.set(id, project.sampleImage(store.conn, id).then((blob) => URL.createObjectURL(blob)).catch((err) => {
            images.delete(id);
            throw err;
        }));
    }
    return images.get(id);
}

/** A sample's picture with its boxes, letterboxed in a 4:3 frame. */
export function sampleFrame(sample) {
    const img = el('img', { alt: sample.filename });
    const fit = el('div', { class: 'fit' }, img);
    const frame = el('div', { class: 'frame' }, fit);
    fit.hidden = true;
    img.addEventListener('load', () => {
        const { width, height } = sample.imageDimensions ?? { width: img.naturalWidth, height: img.naturalHeight };
        fit.style.aspectRatio = `${width} / ${height}`;
        fit.style[width / height > 4 / 3 ? 'width' : 'height'] = '100%';
        fit.append(...(sample.boundingBoxes ?? []).map((b) => boxElement({ label: b.label, x: b.x / width, y: b.y / height, w: b.width / width, h: b.height / height })));
        fit.hidden = false;
    }, { once: true });
    imageUrl(sample.id).then((url) => { img.src = url; }).catch(() => frame.replaceChildren(el('p', { class: 'small' }, 'No preview')));
    return frame;
}

let category = 'training';
let offset = 0;
let run = 0;
let stale = true;
const labelsOf = (s) => [...new Set((s.boundingBoxes ?? []).map((b) => b.label))];

async function load() {
    const mine = ++run;
    stale = false;
    if (!$('samples').children.length) note('project-gallery-note', 'Loading images…');
    const { samples, totalCount } = await project.samples(store.conn, { category, limit: PAGE, offset, label: $('label-filter').value });
    if (mine !== run) return;
    if (!samples.length && offset) {
        offset = Math.max(0, offset - PAGE);
        return load();
    }
    note('project-gallery-note', samples.length ? '' : $('label-filter').value ? 'No images with this label here.'
        : `No images in the ${category === 'training' ? 'training' : 'test'} set yet. Use Capture images to add some.`);
    $('samples').replaceChildren(...samples.map((s) => {
        const names = labelsOf(s);
        const open = el('button', { type: 'button', 'aria-label': `View ${s.filename}` }, sampleFrame(s),
            el('span', { class: 'cap2' }, names.length ? names.join(', ') : 'No boxes'));
        open.addEventListener('click', () => view(s));
        return el('li', {}, open);
    }));
    $('pager').hidden = totalCount <= PAGE;
    $('page-info').textContent = `${offset + 1}-${offset + samples.length} of ${totalCount}`;
    $('page-prev').disabled = offset === 0;
    $('page-next').disabled = offset + PAGE >= totalCount;
}
const reload = () => load().catch((err) => fail('project-gallery-note', err));

function view(s) {
    const close = el('button', { type: 'button', class: 'plain' }, 'Close');
    close.addEventListener('click', () => { $('sample-view').hidden = true; });
    const edit = el('button', { type: 'button' }, 'Edit boxes');
    edit.addEventListener('click', () => editBoxes(s.id));
    const boxes = s.boundingBoxes ?? [];
    $('sample-view').replaceChildren(sampleFrame(s), el('div', {}, el('h4', {}, s.filename),
        el('dl', {}, ...[['Added', showDate(s.added ?? s.created)], ['Set', s.category === 'testing' ? 'Test' : 'Training'],
            ['Boxes', boxes.length ? boxes.map((b) => `${b.label} (${b.width} × ${b.height})`).join(', ') : 'None']]
            .flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)])), el('div', { class: 'right' }, close, ...(store.state?.boxes ? [edit] : []))));
    $('sample-view').hidden = false;
    $('sample-view').scrollIntoView({ block: 'nearest' });
}

function choose(set) {
    category = set;
    offset = 0;
    for (const b of document.querySelectorAll('[data-set]')) b.setAttribute('aria-pressed', b.dataset.set === set);
    $('sample-view').hidden = true;
    reload();
}
for (const b of document.querySelectorAll('[data-set]')) b.addEventListener('click', () => choose(b.dataset.set));
$('label-filter').addEventListener('change', () => choose(category));
const turn = (by) => () => {
    offset += by * PAGE;
    return load();
};
onClick('page-prev', 'project-gallery-note', turn(-1));
onClick('page-next', 'project-gallery-note', turn(1));
$('refresh-project-gallery').addEventListener('click', () => busy($('refresh-project-gallery'), 'project-gallery-note', async () => {
    await load();
    emit('uploaded');
}));

bus.addEventListener('project', () => {
    const { state } = store;
    $('n-training').textContent = state.training;
    $('n-testing').textContent = state.testing;
    $('n-unlabeled').textContent = state.unlabeled ? `(${state.unlabeled})` : '';
    $('n-unlabeled').title = state.unlabeled ? `${plural(state.unlabeled)} waiting for boxes` : '';
    $('open-labeling').disabled = !state.boxes || state.unlabeled === 0;
    const before = $('label-filter').value;
    $('label-filter').replaceChildren(el('option', { value: '' }, 'All labels'), ...state.labels.map((l) => el('option', { value: l }, l)));
    $('label-filter').value = state.labels.includes(before) ? before : '';
    stale = true;
    if (isOpen('samples')) reload();
});
bus.addEventListener('page', () => { if (stale && store.state && isOpen('samples')) reload(); });

// ---- The panel beside it, for adding images

$('capture-toggle').addEventListener('click', () => {
    const open = $('capture-panel').hidden;
    $('capture-panel').hidden = !open;
    $('data-grid').classList.toggle('split', open);
    $('capture-toggle').setAttribute('aria-expanded', open);
    $('capture-toggle').textContent = open ? 'Close capture' : 'Capture images';
    emit('page');           // starts or stops the live view
});
