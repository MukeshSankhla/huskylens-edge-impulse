/*
 * project.js: what this extension does inside an Edge Impulse project.
 * Paths are from https://studio.edgeimpulse.com/openapi.yml
 */
import { studioFetch, studioJson } from './studio.js';

export const BLOCK_NAME = 'YOLO11n for HuskyLens V2';      // "info.name" in learning-block/parameters.json
export const SIZES = [224, 320, 640];                       // what the camera accepts

const DETECTION = 'keras-object-detection';

const api = (conn, path = '') => `/api/${conn.projectId}${path}`;
const get = (conn, path) => studioJson(conn, api(conn, path));
const post = (conn, path, body) => studioJson(conn, api(conn, path), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
});

/**
 * Looks for our model everywhere Studio can list it. The list on a learning block (getKeras) is what
 * Studio's own “Choose a different model” uses, but it needs a block, so new projects don't have it.
 * `pushed` holds the ids our block got when it was uploaded from this PC.
 * Returns { ids (best first), listed (whether Studio offers one), seen (names of all custom models, for error messages) }.
 */
async function findModels(conn, keras, pushed) {
    const nothing = () => ({});
    const [all, blocks] = await Promise.all([
        get(conn, '/transfer-learning-models').catch(nothing), get(conn, '/impulse/blocks').catch(nothing)]);
    const custom = [...(keras?.transferLearningModels ?? []), ...(all.transferLearningModels ?? []), ...(blocks.learnBlocks ?? [])]
        .filter((m) => m.organizationModelId && !m.blockNoLongerAvailable);
    // Studio can add the owner or a version to a name
    const known = new Set(pushed.map((b) => b.id));
    const ours = (m) => known.has(m.organizationModelId) || [m.name, m.shortName, m.title].some((n) => /yolo\s*11n?\s+for\s+huskylens/i.test(n ?? ''));
    const listed = custom.filter(ours).map((m) => m.organizationModelId).sort((a, b) => b - a);
    return {
        ids: [...new Set([...listed, ...pushed.map((b) => b.id)])],
        listed: listed.length > 0,
        seen: [...new Set(custom.map((m) => m.name ?? m.title))],
    };
}

const customLayer = (keras) => keras?.visualLayers?.find((l) => l.type === 'transfer_organization');

/** Whether this learning block uses our model. */
async function usesOurs(conn, learnId, keras, ids) {
    const layer = customLayer(keras);
    if (layer && ids.includes(layer.organizationModelId)) return true;
    if (!layer && keras.visualLayers?.length) return false;      // another model was chosen since
    return Boolean(await readManifest(conn, learnId));           // only our model leaves this file
}

/** Everything the side panel, Overview and Prepare pages show. */
export async function inspect(conn, pushed = []) {
    const count = (category) => get(conn, `/raw-data/count?category=${category}`).then((r) => r.count);
    const [info, { impulse }, training, testing] = await Promise.all([
        get(conn), get(conn, '/impulse'), count('training'), count('testing')]);
    const { project } = info;
    const target = info.latencyDevices?.find((d) => d.selected);
    const sets = info.dataSummaryPerCategory ?? { training: info.dataSummary };
    const labels = [...new Set([...(sets.training?.labels ?? []), ...(sets.testing?.labels ?? [])])];
    const boxes = project.labelingMethod === 'object_detection';
    // The queue only exists for bounding box projects
    const unlabeled = boxes
        ? (await get(conn, '/raw-data/label-object-detection-queue/count').catch(() => ({}))).samplesCount : undefined;

    const input = impulse?.inputBlocks?.find((b) => b.type === 'image');
    const learn = impulse?.learnBlocks?.find((b) => b.type === DETECTION);
    const hasImpulse = Boolean(impulse?.inputBlocks?.length || impulse?.dspBlocks?.length || impulse?.learnBlocks?.length);
    const sizeOk = Boolean(input && input.imageWidth === input.imageHeight && SIZES.includes(input.imageWidth));
    // Right blocks, so at most the image size has to change
    const adaptable = Boolean(input && learn && impulse.dspBlocks.some((d) => learn.dsp?.includes(d.id) && d.type === 'image'));
    const usable = adaptable && sizeOk;
    const keras = learn ? await get(conn, `/training/keras/${learn.id}`) : undefined;
    const { ids, listed, seen } = await findModels(conn, keras, pushed);
    const chosen = usable && await usesOurs(conn, learn.id, keras, ids);
    return {
        target: target?.name, gpu: Boolean(info.performance?.gpu),
        name: project.name, photos: training + testing, training, testing, labels,
        input, processing: (impulse?.dspBlocks ?? []).map((b) => b.name ?? b.type),
        cycles: keras?.customParameters?.epochs ?? keras?.trainingCycles, batch: keras?.customParameters?.['batch-size'] ?? keras?.batchSize,
        unlabeled, boxes, listed, seen, pushed, hasImpulse, adaptable, usable, chosen, impulse,
        owner: project.owner, size: input?.imageWidth, height: input?.imageHeight, learnId: adaptable ? learn.id : undefined, dspIds: adaptable ? learn.dsp : [],
        blockNames: (impulse?.learnBlocks ?? []).map((b) => b.name),
    };
}

export const useBoxes = (conn) => post(conn, '', { labelingMethod: 'object_detection' });

/** Selects our model on a learning block. If Studio refuses, puts the old choice back and explains. */
async function selectModel(conn, learnId, pushed) {
    const path = `/training/keras/${learnId}`;
    const before = await get(conn, path);
    const { ids, seen } = await findModels(conn, before, pushed);
    const errors = [];
    for (const id of ids) {
        if (customLayer(before)?.organizationModelId === id) return;
        try {
            await post(conn, path, { mode: 'visual', visualLayers: [{ type: 'transfer_organization', organizationModelId: id }] });
            if (customLayer(await get(conn, path))?.organizationModelId === id) return;
            errors.push(`block ${id} was not kept`);
        } catch (err) {
            errors.push(`block ${id}: ${err.message}`);
        }
    }
    if (errors.length) {
        await post(conn, path, { mode: before.mode, visualLayers: before.visualLayers,
            ...(before.mode === 'expert' ? { script: before.script } : {}) }).catch(() => {});
    }
    throw new Error(`Studio does not offer “${BLOCK_NAME}” to this project. ` +
        (seen.length ? `Custom models it offers: ${seen.join(', ')}. ` : 'It offers no custom models. ') +
        (errors.length ? `Tried by number: ${errors.join('; ')}.` : 'Upload the block first (see the README).'));
}

/** Sets the project up for our model. Keeps the current blocks when only the model or image size is wrong. */
export async function addYolo(conn, state, size) {
    if (!state.boxes) await post(conn, '', { labelingMethod: 'object_detection' });
    if (state.adaptable) {
        // First the step that can fail, and only then the change to the impulse
        await selectModel(conn, state.learnId, state.pushed);
        if (!state.usable) {
            const clean = (blocks) => (blocks ?? []).map(({ createdBy, createdAt, ...rest }) => rest);
            await post(conn, '/impulse', {
                inputBlocks: clean(state.impulse.inputBlocks).map((b) => (b.type === 'image' ? { ...b, imageWidth: size, imageHeight: size } : b)),
                dspBlocks: clean(state.impulse.dspBlocks),
                learnBlocks: clean(state.impulse.learnBlocks),
                ...(state.impulse.postProcessingBlocks?.length ? { postProcessingBlocks: clean(state.impulse.postProcessingBlocks) } : {}),
            });
            await selectModel(conn, state.learnId, state.pushed);
        }
    } else {
        await selectModel(conn, await createImpulse(conn, size), state.pushed);
    }
    const after = await inspect(conn, state.pushed);
    if (!after.chosen) throw new Error('Studio did not keep the YOLO11 setup. Open Create impulse in Studio to check it.');
    return after;
}

async function createImpulse(conn, size) {
    const { dspBlocks } = await get(conn, '/impulse/blocks');
    const image = dspBlocks.find((b) => b.type === 'image' && !b.organizationId);
    if (!image) throw new Error('This project does not offer the Image processing block.');
    const newId = async () => (await post(conn, '/impulse/get-new-block-id')).blockId;
    const inputId = await newId();
    const dspId = await newId();
    const learnId = await newId();
    await post(conn, '/impulse', {
        // YOLO is trained on whole, padded images, so don't crop
        inputBlocks: [{ id: inputId, type: 'image', name: 'Image data', title: 'Image data',
            imageWidth: size, imageHeight: size, resizeMode: 'fit-long', resizeMethod: 'lanczos3' }],
        dspBlocks: [{ id: dspId, type: 'image', name: 'Image', title: 'Image', axes: ['image'],
            input: inputId, implementationVersion: image.latestImplementationVersion }],
        learnBlocks: [{ id: learnId, type: DETECTION, name: 'Object detection', title: 'Object Detection (Images)',
            dsp: [dspId] }],
    });
    return learnId;
}

const clean = (text) => text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').replace(/[^\n]*\r(?!\n)/g, '');

/** The newest training job with its output: { id, running, failed, date, log, cycle, cycles, classes, history }, or undefined. */
export async function lastTraining(conn, learnId) {
    const { jobs } = await get(conn, '/jobs/all?limit=100');
    const job = jobs.filter((j) => j.key === `keras-${learnId}` || /learn-train|train.*keras/i.test(j.categoryKey ?? '') || /^training/i.test(j.category ?? ''))
        .sort((a, b) => b.created.localeCompare(a.created))[0];
    if (!job) return undefined;
    const log = await jobLog(conn, job.id);
    // YOLO starts a line with "12/50  0G" for each training cycle
    const cycles = [...log.matchAll(/^\s*(\d+)\/(\d+)\s+[\d.]+G/gm)].at(-1);
    return {
        id: job.id, running: !job.finished, failed: Boolean(job.finished) && job.finishedSuccessful === false,
        date: job.finished ?? job.created, log,
        cycle: cycles ? Number(cycles[1]) : undefined, cycles: cycles ? Number(cycles[2]) : undefined,
        classes: readScores(log), history: readHistory(log),
    };
}

export async function jobLog(conn, jobId) {
    const { stdout } = await get(conn, `/jobs/${jobId}/stdout?limit=1000`);
    // Lines written in the same moment keep the order they came in; Studio sends the newest first
    const newestFirst = stdout.length > 1 && stdout[0].created > stdout.at(-1).created;
    return clean((newestFirst ? [...stdout].reverse() : stdout).map((l) => l.data).join(''));
}

/** Waits for a job. Calls onLog with its output so far. Throws when the job fails. */
export async function waitForJob(conn, jobId, onLog = () => {}) {
    for (;;) {
        const [{ job }, log] = await Promise.all([get(conn, `/jobs/${jobId}/status`), jobLog(conn, jobId).catch(() => '')]);
        onLog(log);
        if (job.finished) {
            if (job.finishedSuccessful === false) throw new Error('The job failed in Edge Impulse. See its output for the reason.');
            return;
        }
        await new Promise((r) => setTimeout(r, 2000));
    }
}
export const cancelJob = (conn, jobId) => post(conn, `/jobs/${jobId}/cancel`);

// Segmentation prints four scores for the boxes and then four for the outlines. The last four are the ones to show.
const lastFour = (text) => text.trim().split(/\s+/).slice(-4).map(Number);

/** Losses and scores for each training cycle that is still in YOLO's output. */
function readHistory(log) {
    const cycles = new Map();
    let current;
    let losses = ['box', 'cls', 'dfl'];
    for (const line of log.split('\n')) {
        // "  Epoch   GPU_mem   box_loss   seg_loss   cls_loss   dfl_loss   Instances   Size" names the columns of
        // "  12/50   0G   1.234   0.345   2.345   1.456   22   320: 100%"
        const head = line.match(/^\s*Epoch\s+GPU_mem\s+(.+?)\s+Instances/);
        if (head) losses = head[1].split(/\s+/).map((name) => name.replace('_loss', ''));
        const row = line.match(/^\s*(\d+)\/\d+\s+[\d.]+G((?:\s+[\d.]+)+)/);
        if (row) {
            const values = row[2].trim().split(/\s+/).map(Number);
            current = { cycle: Number(row[1]), ...Object.fromEntries(losses.map((name, i) => [name, values[i]])) };
            cycles.set(current.cycle, current);
            continue;
        }
        const all = line.match(/^\s*all\s+\d+\s+\d+((?:(?:\s+[\d.]+){4}){1,2})\s*$/);
        // The table after the last cycle is the final check of the best model, not another cycle
        if (all && current && current.map50 === undefined) {
            [current.precision, current.recall, current.map50, current.map] = lastFour(all[1]);
        }
    }
    return [...cycles.values()];
}

/** YOLO's last results table: [{ name, images, objects, precision, recall, map50, map }], "all" first. */
function readScores(log) {
    const table = log.slice(log.lastIndexOf('mAP50-95')).split('\n').slice(1);
    const rows = [];
    for (const line of table) {
        const m = line.match(/^\s*(.+?)\s+(\d+)\s+(\d+)((?:(?:\s+[\d.]+){4}){1,2})\s*$/);
        if (!m) break;
        const [images, objects] = [Number(m[2]), Number(m[3])];
        const [precision, recall, map50, map] = lastFour(m[4]);
        rows.push({ name: m[1].trim(), images, objects, precision, recall, map50, map });
    }
    return log.includes('mAP50-95') ? rows : [];
}

const customData = (conn, learnId, rest) => api(conn, `/learn-data/${learnId}/custom-data/${rest}`);

/** What our learning block left behind after training, or undefined. */
async function readManifest(conn, learnId) {
    // Blocks of other types can refuse this call
    const { files } = await studioJson(conn, customData(conn, learnId, 'list')).catch(() => ({ files: [] }));
    if (!files.some((f) => f.path === 'manifest.json')) return undefined;
    const manifest = await (await studioFetch(conn, customData(conn, learnId, 'read?path=manifest.json'))).json();
    return manifest.kind === 'huskylens-v2' && manifest.version === 1 ? manifest : undefined;
}

/** The trained model in this project: { learnId, manifest }, or undefined. */
export async function findTrained(conn) {
    const { impulse } = await get(conn, '/impulse');
    for (const { id } of impulse?.learnBlocks ?? []) {
        const manifest = await readManifest(conn, id);
        if (manifest) {
            // Studio's own results: scores for each model type and estimates for the project's target
            const meta = await get(conn, `/training/keras/${id}/metadata?excludeLabels=true`).catch(() => undefined);
            return { learnId: id, manifest, meta };
        }
    }
    return undefined;
}

// ---- Images in the project

export const samples = (conn, { category, limit, offset, label }) => get(conn, `/raw-data?${new URLSearchParams({
    category, limit, offset, excludeSensors: true, ...(label ? { labels: JSON.stringify([label]) } : {}) })}`);
export const sampleInfo = async (conn, id) => (await get(conn, `/raw-data/${id}?limitPayloadValues=1`)).sample;
export const labelQueue = async (conn) => (await get(conn, '/raw-data/label-object-detection-queue')).samples.map((s) => s.id);
/** boxes: [{ label, x, y, width, height }] in pixels of the original image */
export const saveBoxes = (conn, id, boundingBoxes) => post(conn, `/raw-data/${id}/bounding-boxes`, { boundingBoxes });
export const trackObjects = async (conn, sourceSampleId, nextSampleId) => (await post(conn, '/raw-data/track-objects', { sourceSampleId, nextSampleId })).boundingBoxes;
export const autolabel = async (conn, id, neuralNetwork) => (await post(conn, `/raw-data/${id}/autolabel`, { neuralNetwork })).results;
export const removeSample = (conn, id) => studioJson(conn, api(conn, `/raw-data/${id}`), { method: 'DELETE' });
export const sampleImage = async (conn, id) => (await studioFetch(conn, api(conn, `/raw-data/${id}/image`))).blob();

// ---- Processing block and features

export const dspConfig = (conn, id) => get(conn, `/dsp/${id}`);
export const saveDsp = (conn, id, config) => post(conn, `/dsp/${id}`, { config });
export const startFeatures = async (conn, dspId) => (await post(conn, '/jobs/generate-features', { dspId })).id;
export const featureInfo = (conn, id) => get(conn, `/dsp/${id}/metadata?excludeIncludedSamples=true`);
/** Points for the feature explorer: [{ x, y, label, sample }]. Studio insists on a third axis, even for two. */
export async function featurePoints(conn, id) {
    const { data } = await get(conn, `/dsp/${id}/features/get-graph/training?featureAx1=0&featureAx2=1&featureAx3=2`);
    return data.map((d) => ({ x: d.X[0], y: d.X[1], label: d.yLabel, sample: d.sample })).filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
}

// ---- Training

/** The block's own settings (when Studio lists them) and the saved values. */
export async function trainSettings(conn, learnId, pushed) {
    const keras = await get(conn, `/training/keras/${learnId}`);
    const all = await get(conn, '/transfer-learning-models').catch(() => ({}));
    const { ids } = await findModels(conn, keras, pushed);
    const id = customLayer(keras)?.organizationModelId ?? ids[0];
    const models = [...(keras.transferLearningModels ?? []), ...(all.transferLearningModels ?? [])];
    const model = models.find((m) => m.organizationModelId === id && m.customParameters) ?? models.find((m) => ids.includes(m.organizationModelId) && m.customParameters);
    return { keras, params: model?.customParameters ?? OUR_PARAMETERS, values: keras.customParameters ?? {}, listed: Boolean(model) };
}
// What the first version of the block offers, for projects where Studio doesn't list the block
const OUR_PARAMETERS = [
    { name: 'Number of training cycles', param: 'epochs', type: 'int', defaultValue: '50', help: 'Number of epochs to train for.' },
    { name: 'Batch size', param: 'batch-size', type: 'int', defaultValue: '16', help: 'Lower this if training runs out of memory.' },
];
export const saveTraining = (conn, learnId, settings) => post(conn, `/training/keras/${learnId}`, settings);
export const startTraining = async (conn, learnId, settings) => (await post(conn, `/jobs/train/keras/${learnId}`, settings)).id;

/** Pictures with the outlines our block traced for segmentation. */
export const outlineSheet = async (conn, { learnId, manifest }) =>
    (await studioFetch(conn, customData(conn, learnId, `read?path=${encodeURIComponent(manifest.outlines)}`))).blob();

export async function downloadTrained(conn, { learnId, manifest }) {
    return (await studioFetch(conn, customData(conn, learnId, `read?path=${encodeURIComponent(manifest.file)}`))).blob();
}
