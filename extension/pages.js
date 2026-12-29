/* pages.js: Overview and Prepare project. */
import { describeError, el } from './studio.js';
import * as project from './project.js';
import { featureExplorer } from './charts.js';
import { renderParams } from './params.js';
import { duration, memory, metric, renderResults } from './results.js';
import { openFirstUnlabeled } from './label.js';
import { sampleFrame } from './samples.js';
import { $, bus, busy, emit, fail, helper, isOpen, note, onClick, onSubmit, openPage, plural, showDate, store } from './ui.js';

const FEW_PHOTOS = 30;

/** Reads the project again and tells every page. */
export async function refreshProject() {
    const { blocks } = await helper('blocks').catch(() => ({ blocks: [] }));
    const [state, trained] = await Promise.all([project.inspect(store.conn, blocks), project.findTrained(store.conn)]);
    Object.assign(store, { state, trained, job: undefined });
    emit('project');
    if (state.learnId) {
        store.job = await project.lastTraining(store.conn, state.learnId).catch(() => undefined);
        emit('job');
    }
}

const terms = (id, pairs) => $(id).replaceChildren(...pairs.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, String(v))]));
const pageButton = (page, text) => {
    const button = el('button', { type: 'button', class: 'link' }, text);
    button.addEventListener('click', () => openPage(page));
    return button;
};
function labelButton() {
    const button = el('button', { type: 'button', class: 'plain' }, 'Label images');
    button.addEventListener('click', () => openFirstUnlabeled().catch((err) => fail('prepare-note', err)));
    return button;
}

// ---- What is ready and what is missing

function boxesButton() {
    const button = el('button', { type: 'button', class: 'plain' }, 'Use bounding boxes');
    button.addEventListener('click', () => busy(button, 'prepare-note', async () => {
        await project.useBoxes(store.conn);
        await refreshProject();
        note('prepare-note', 'The project now uses bounding boxes.', 'good');
    }));
    return button;
}
/** Why the model can't be prepared yet, or ''. */
function blocked({ photos, boxes, unlabeled, labels }) {
    if (!photos) return 'Add images to the project first.';
    if (!boxes) return 'Switch the project to bounding boxes first.';
    if (unlabeled) return `Label all images first. ${plural(unlabeled, 'image')} still ${unlabeled === 1 ? 'has' : 'have'} no boxes.`;
    return labels.length ? '' : 'Label the images first.';
}

/** [{ level: good|warn|bad, title, text, action }] in the order to fix them. */
function review() {
    const { photos, training, testing, unlabeled, labels, chosen, size, boxes } = store.state;
    const list = [];
    if (!photos) list.push({ level: 'bad', title: 'No images in the project', text: 'Collect images of every object from different angles and distances.', action: pageButton('data', 'Data acquisition') });
    else if (photos < FEW_PHOTOS) list.push({ level: 'warn', title: `Only ${plural(photos, 'image')}`, text: `Use at least ${FEW_PHOTOS} for a first model.`, action: pageButton('data', 'Data acquisition') });
    else list.push({ level: 'good', title: `${plural(photos, 'image')} in the project` });

    if (photos && !boxes) list.push({ level: 'bad', title: 'The project does not use bounding boxes', text: 'YOLO11 learns from boxes around objects. Switch the project, then label the images.', action: boxesButton() });
    else if (unlabeled) list.push({ level: 'bad', title: `${plural(unlabeled, 'image')} without boxes`, text: 'Draw a box around every object.', action: labelButton() });
    else if (photos && !labels.length) list.push({ level: 'bad', title: 'No labels yet', text: 'Draw a box around every object.', action: labelButton() });
    else if (photos) list.push({ level: 'good', title: labels.length ? `All images labeled: ${labels.join(', ')}` : 'No images waiting for boxes' });

    if (photos && !testing) list.push({ level: 'warn', title: 'No test images', text: 'Without them you can\'t check the model on images it has never seen.', action: pageButton('data', 'Data acquisition') });
    else if (photos && !training) list.push({ level: 'bad', title: 'No training images', text: 'All images are in the test set.', action: pageButton('data', 'Data acquisition') });
    else if (photos) list.push({ level: 'good', title: `${training} training and ${testing} test images` });

    if (chosen) list.push({ level: 'good', title: `YOLO11 is set up for ${size} × ${size} images` });
    else list.push({ level: 'bad', title: 'The model is not prepared', text: 'Use Prepare model below.' });
    return list;
}

let addArmed = false;
function drawPrepare() {
    const list = review();
    const words = { good: 'Ready', warn: 'Advice', bad: 'Missing' };
    $('checks').replaceChildren(...list.map(({ level, title, text, action }) => {
        const item = el('li', {}, el('span', { class: `tag ${level}` }, words[level]), el('div', {}, el('b', {}, title), ...(text ? [` ${text}`] : [])));
        if (action) item.append(action);
        return item;
    }));
    const open = list.filter((c) => c.level === 'bad').length;
    $('ready').hidden = open > 0;
    $('todo-count').hidden = open === 0;
    $('todo-count').textContent = open;

    const { state } = store;
    addArmed = false;
    $('add').textContent = 'Prepare model';
    $('add').disabled = Boolean(blocked(state));
    $('model-size').disabled = Boolean(blocked(state));
    $('add-blocked').textContent = blocked(state);
    $('add-block').hidden = state.chosen;
    $('model-size').closest('label').hidden = state.usable;
    $('add-text').textContent = state.usable
        ? 'This project already has an object detection block. The button switches its model to YOLO11.'
        : state.adaptable
            ? `This project's impulse uses ${state.size} × ${state.height} images, which HuskyLens can't use. The button changes the image size and switches the model to YOLO11. Your images and boxes stay.`
            : 'Sets up the impulse for you: image input, processing block and the YOLO11 model.';
}

async function addYolo() {
    const { state } = store;
    if (blocked(state)) throw new Error(blocked(state));
    // Changing someone's impulse loses its trained model, so ask once more on the button itself
    if (state.hasImpulse && !state.usable && !addArmed) {
        addArmed = true;
        const names = state.blockNames.length ? ` (${state.blockNames.join(', ')})` : '';
        $('add').textContent = state.adaptable ? 'Change impulse' : 'Replace impulse';
        note('prepare-note', (state.adaptable
            ? 'A model already trained in this project will have to be trained again. '
            : `This project already has an impulse${names} that HuskyLens can't use. Continuing deletes it and any model trained with it. `) +
            `Press “${$('add').textContent}” to go on.` +
            (state.listed || state.adaptable ? '' : ` Studio has not listed the “${project.BLOCK_NAME}” block for this project, so it may not be available afterwards.`), 'bad');
        return;
    }
    note('prepare-note', 'Preparing the model…');
    try {
        await project.addYolo(store.conn, state, Number($('model-size').value));
    } catch (err) {
        if (state.owner) err.message += ` This project belongs to ${state.owner}.`;
        throw err;
    }
    await refreshProject();
    note('prepare-note', 'The model is ready. Next, generate features below.', 'good');
}

// ---- Parameters and features

let dspForm;
let featureRun = 0;
async function drawFeatures() {
    const { state } = store;
    const dspId = state.dspIds?.[0];
    $('features').hidden = !dspId;
    if (!dspId) return;
    const run = ++featureRun;
    const { dsp, config = [], configError } = await project.dspConfig(store.conn, dspId);
    if (run !== featureRun) return;
    const items = config.flatMap((g) => g.items);
    dspForm = renderParams($('dsp-params'), items);
    if (configError) note('dsp-note', configError, 'bad');
    else warnColour();
    $('dsp-device').textContent = state.target ? `(${state.target})` : '';
    $('dsp-perf').replaceChildren(...(dsp.performance
        ? [metric('Processing time', duration(dsp.performance.latency), 'clock', 'primary'), metric('Peak RAM usage', memory(dsp.performance.ram), 'memory', 'warning')]
        : [el('p', { class: 'small' }, 'Shown after generating features.')]));
    const { generated } = dsp.features;
    const meta = generated ? await project.featureInfo(store.conn, dspId).catch(() => undefined) : undefined;
    if (run !== featureRun) return;
    terms('feature-info', [
        ['Data in training set', plural(state.training, 'image')],
        ['Classes', dsp.classes?.length ? `${dsp.classes.length} (${dsp.classes.join(', ')})` : 'None yet'],
        ['Training windows', dsp.expectedWindowCount || state.training],
        ['Features', generated ? `${(meta?.featureCount ?? dsp.features.count ?? 0).toLocaleString()} for each image` : 'Not generated yet'],
        ...(meta?.created ? [['Generated', showDate(meta.created)]] : []),
    ]);
    if (!generated) return drawExplorer([], 'Generate features to see the feature explorer.');
    if (meta?.featureExplorerJobId && !meta.featureExplorerJobFailed) {
        drawExplorer([], 'Edge Impulse is preparing the feature explorer…');
        await new Promise((r) => setTimeout(r, 4000));
        if (run === featureRun && isOpen('features')) return drawFeatures();
        return;
    }
    const points = await project.featurePoints(store.conn, dspId);
    if (run === featureRun) drawExplorer(points, 'Edge Impulse has no feature explorer for this data.');
}
const showFeatures = () => drawFeatures().catch((err) => fail('feature-note', err));

function warnColour() {
    const grey = Object.entries(dspForm.read()).some(([k, v]) => k === 'channels' && /gr[ae]y/i.test(v));
    note('dsp-note', grey ? 'YOLO11 for HuskyLens needs RGB images. Set Color depth to RGB.' : '', 'bad');
    return !grey;
}

function drawExplorer(points, message) {
    $('explorer-count').textContent = points.length ? plural(points.length, 'image') : '';
    $('explorer-sample').hidden = !points.length;
    $('explorer-sample').replaceChildren(el('p', { class: 'small' }, 'Select a point to see its image.'));
    $('explorer').replaceChildren(points.length ? featureExplorer(points, pick) : el('p', { class: 'last small' }, message));
}
async function pick(point) {
    try {
        const sample = await project.sampleInfo(store.conn, point.sample.id);
        $('explorer-sample').replaceChildren(sampleFrame(sample), el('p', { class: 'small' }, `${sample.filename} · ${point.label}`));
    } catch (err) {
        $('explorer-sample').replaceChildren(el('p', { class: 'small' }, describeError(err)));
    }
}

async function saveParameters() {
    await project.saveDsp(store.conn, store.state.dspIds[0], dspForm.read());
    if (warnColour()) note('dsp-note', 'Saved. Generate features again to use the new parameters.', 'good');
}
async function generate() {
    const dspId = store.state.dspIds[0];
    if (!warnColour()) return;
    $('feature-bar').hidden = false;
    note('feature-note', 'Generating features in Edge Impulse…');
    try {
        await project.saveDsp(store.conn, dspId, dspForm.read());
        const job = await project.startFeatures(store.conn, dspId);
        await project.waitForJob(store.conn, job, (log) => {
            $('feature-log-box').hidden = !log;
            $('feature-log').textContent = log;
            $('feature-log').scrollTop = $('feature-log').scrollHeight;
        });
        note('feature-note', 'Features generated.', 'good');
    } finally {
        $('feature-bar').hidden = true;
        showFeatures();
    }
}

// ---- Overview

const tile = (value, label) => el('div', {}, el('span', { class: 'cap' }, label), el('b', {}, String(value)));
function drawOverview() {
    const { state, trained } = store;
    $('project-name').textContent = state.name ?? `Project ${store.conn.projectId}`;
    $('project-owner').textContent = state.owner ? `by ${state.owner}` : '';
    $('tiles').replaceChildren(tile(state.photos, 'Images'), tile(state.training, 'Training'), tile(state.testing, 'Test'),
        tile(state.unlabeled ?? 0, 'Without boxes'), tile(state.labels.length, 'Labels'));
    terms('impulse-info', state.hasImpulse ? [
        ['Image size', state.input ? `${state.input.imageWidth} × ${state.input.imageHeight}` : 'No image input'],
        ['Processing block', state.processing.join(', ') || 'None'],
        ['Learning block', state.blockNames.join(', ') || 'None'],
        ['Labels', state.labels.join(', ') || 'None'],
    ] : [['Status', 'Not created yet']]);
    terms('model-info', [
        ['Model', state.chosen ? 'YOLO11n for HuskyLens 2' : 'Not prepared yet'],
        ...(trained ? [['Model type', trained.manifest.task === 'segment' ? 'Instance segmentation (outlines)' : 'Object detection (boxes)']] : []),
        ...(state.chosen && state.cycles ? [['Training cycles', state.cycles]] : []),
        ...(state.chosen && state.batch ? [['Batch size', state.batch]] : []),
        ['Trained', trained ? (trained.meta?.created ? showDate(trained.meta.created) : 'Yes') : 'Not yet'],
    ]);
    const missing = review().find((c) => c.level === 'bad');
    const [text, label, target] = !state.photos ? ['Next: collect images with the camera.', 'Data acquisition', 'data']
        : missing ? [`Next: ${missing.title[0].toLowerCase()}${missing.title.slice(1)}.`.replace('yOLO', 'YOLO'), 'Prepare project', 'prepare']
            : trained ? ['The model is trained. Try it live or install it on the camera.', 'Deployment', 'deploy']
                : ['The project is ready to train.', 'Train Model', 'train'];
    $('next-step').hidden = false;
    $('next-text').textContent = text;
    $('next-go').textContent = label;
    $('next-go').onclick = () => openPage(target);
    drawLastModel();
}
function drawLastModel() {
    const { trained, job, state } = store;
    $('last-model').hidden = !trained;
    if (!trained) return;
    const m = trained.manifest;
    $('last-model-info').textContent = `${m.classes.join(', ')} · ${m.size} × ${m.size}${trained.meta?.created ? ` · ${showDate(trained.meta.created)}` : ''}`;
    renderResults($('last-results'), { trained, job, target: state.target });
}

// ---- Wiring

bus.addEventListener('project', () => {
    drawOverview();
    drawPrepare();
    if (isOpen('page-prepare')) showFeatures();
});
bus.addEventListener('job', drawLastModel);
bus.addEventListener('uploaded', () => refreshProject().catch(() => {}));
bus.addEventListener('page', () => { if (store.state && isOpen('page-prepare')) showFeatures(); });
onClick('refresh-overview', 'overview-note', async () => {
    await refreshProject();
    note('overview-note', '');
});
onClick('refresh-prepare', 'prepare-note', async () => {
    await refreshProject();
    note('prepare-note', '');
});
$('add').addEventListener('click', () => busy($('add'), 'prepare-note', addYolo));
onSubmit('dsp-form', 'dsp-note', saveParameters);
onClick('generate', 'feature-note', generate);

export function startPages() {
    return refreshProject().catch((err) => {
        $('project-name').textContent = `Project ${store.conn.projectId}`;
        fail('overview-note', err);
        note('prepare-note', describeError(err), 'bad');
    });
}
