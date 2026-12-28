/* train.js: the Train Model page. Settings, training, and its results. */
import { el } from './studio.js';
import * as project from './project.js';
import { renderParams } from './params.js';
import { refreshProject } from './pages.js';
import { renderResults, trainingCharts } from './results.js';
import { $, bus, busy, fail, isOpen, note, onClick, onSubmit, showDate, sleep, store, studioLink } from './ui.js';

// Studio adds these to every custom block, so they aren't in the block's own list
function advancedItems(keras, gpu) {
    return [
        { name: 'Validation set size (%)', param: '_split', type: 'float', minVal: 1, maxVal: 99, defaultValue: String(Math.round((keras.trainTestSplit ?? 0.2) * 1000) / 10), help: 'The part of the training images kept apart to check the model during training.' },
        { name: 'Split train/validation set on metadata key', param: '_key', type: 'string', defaultValue: keras.customValidationMetadataKey ?? '', help: 'Images with the same value for this key stay together in one set. Leave blank for a random split.' },
        ...(gpu ? [{ name: 'Training processor', param: '_processor', type: 'select', defaultValue: '', selectOptions: [{ value: '', optionLabel: 'As set in Studio' }, { value: 'cpu', optionLabel: 'CPU' }, { value: 'gpu', optionLabel: 'GPU' }] }] : []),
    ];
}

let forms;
let formFor;            // the learning block the form was made for
async function drawSettings() {
    const { state, conn } = store;
    if (formFor === state.learnId) return;          // keep what the user has typed
    formFor = state.learnId;
    try {
        const { keras, params, values } = await project.trainSettings(conn, state.learnId, state.pushed);
        const section = (name) => params.filter((p) => (p.section ?? 'main') === name);
        const own = section('advanced');
        const advanced = [...own, ...section('modelProfiling')];
        forms = {
            main: renderParams($('train-params'), section('main'), values),
            augment: renderParams($('augment-params'), section('augmentation'), values),
            advanced: renderParams($('advanced-params'), [...advanced, ...advancedItems(keras, state.gpu)], values),
        };
        $('augment-box').hidden = !section('augmentation').length;
        $('layer-in').textContent = `Input layer (${(3 * state.size * state.size).toLocaleString()} features)`;
        const classes = keras.dependencies?.classes?.length ?? state.labels.length;
        $('layer-out').textContent = `Output layer (${classes} ${classes === 1 ? 'class' : 'classes'})`;
    } catch (err) {
        formFor = undefined;
        throw err;
    }
}

function readSettings() {
    const { _split, _key, _processor, ...advanced } = forms.advanced.read();
    return {
        mode: 'visual', customParameters: { ...forms.main.read(), ...forms.augment.read(), ...advanced },
        trainTestSplit: Number(_split) / 100, customValidationMetadataKey: _key,
        profileInt8: false,         // the helper makes the camera's own int8 model, so Studio's would only cost time
        ...(_processor ? { trainingProcessor: _processor } : {}),
    };
}

async function save() {
    if (!$('train-form').reportValidity()) return;
    await project.saveTraining(store.conn, store.state.learnId, readSettings());
    note('settings-note', 'Saved.', 'good');
}
async function train() {
    const { conn, state } = store;
    const settings = readSettings();
    await project.saveTraining(conn, state.learnId, settings);
    // Training reads the features, so make them first when there are none
    const { dsp } = await project.dspConfig(conn, state.dspIds[0]);
    if (!dsp.features.generated) {
        note('settings-note', 'Generating features first…');
        await project.waitForJob(conn, await project.startFeatures(conn, state.dspIds[0]));
    }
    await project.startTraining(conn, state.learnId, settings);
    note('settings-note', 'Training started in Edge Impulse. It goes on if you close this page.', 'good');
    draw();
}

let run = 0;
let wasRunning = false;
async function drawPage() {
    const mine = ++run;
    const { state, trained } = store;
    $('open-training').href = studioLink(state.learnId ? `learning/keras-object-detection/${state.learnId}` : 'create-impulse');
    const ready = Boolean(state.learnId && state.chosen);
    $('train-grid').hidden = !ready;
    if (!ready) return note('train-note', 'YOLO11 is not set up in this project yet. Go to Prepare project first.');
    note('train-note', '');
    await drawSettings();
    const job = await project.lastTraining(store.conn, state.learnId);
    if (mine !== run) return;
    store.job = job;
    const running = Boolean(job?.running);
    $('train').disabled = running;
    $('log-card').hidden = !job;
    if (job) {
        $('train-state').textContent = running ? (job.cycle ? `Cycle ${job.cycle} of ${job.cycles}` : 'Starting') : job.failed ? 'Failed' : 'Finished';
        $('train-state').className = `tag ${running ? '' : job.failed ? 'bad' : 'good'}`;
        $('train-cancel').hidden = !running;
        $('train-bar').hidden = !running;
        if (running && job.cycle) $('train-bar').value = 100 * job.cycle / job.cycles;
        else $('train-bar').removeAttribute('value');
        if ($('log').textContent !== job.log) {
            $('log').textContent = job.log;
            $('log').scrollTop = $('log').scrollHeight;
        }
        if (job.failed) $('log-box').open = true;
        $('running-charts').replaceChildren(...(running ? trainingCharts(job.history) : []));
    }
    if (wasRunning && !running) {
        wasRunning = false;
        note('settings-note', job?.failed ? 'Training failed. See the training output.' : 'Training finished.', job?.failed ? 'bad' : 'good');
        return refreshProject();        // draws this page again with the new model
    }
    wasRunning = running;
    $('model-date').textContent = trained?.meta?.created ? `Trained ${showDate(trained.meta.created)}` : '';
    if (trained) renderResults($('results'), { trained, job, target: state.target });
    else $('results').replaceChildren(el('p', { class: 'last small' }, running ? 'Results appear here when the training is done.' : 'Not trained yet. Check the settings and press Save & train.'));
    if (running) {
        await sleep(4000);
        if (mine === run && isOpen('page-train')) return drawPage();
    }
}
const draw = () => drawPage().catch((err) => fail('train-note', err));

bus.addEventListener('project', () => { if (isOpen('page-train')) draw(); });
bus.addEventListener('page', () => { if (store.state && isOpen('page-train')) draw(); });
onSubmit('train-form', 'settings-note', train);
$('save-train').addEventListener('click', () => busy($('save-train'), 'settings-note', save));
onClick('train-cancel', 'train-note', async () => {
    await project.cancelJob(store.conn, store.job.id);
    note('settings-note', 'Cancelling…');
});
onClick('refresh-train', 'train-note', async () => {
    formFor = undefined;
    await refreshProject();
});
