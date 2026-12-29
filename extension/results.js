/* results.js: the results of a training, laid out like Studio's own "Model" panel. */
import { el } from './studio.js';
import { lineChart } from './charts.js';
import * as project from './project.js';
import { store } from './ui.js';

const ICONS = {
    chart: 'M4 4v16h16M7 15l4-4 3 3 5-6', target: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8', list: 'M9 6h11M9 12h11M9 18h11M4 6h.5M4 12h.5M4 18h.5',
    clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 7v5l3 2', memory: 'M4 8h16v8H4zM7 16v3M12 16v3M17 16v3M8 11v2M12 11v2M16 11v2', chip: 'M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4',
};
export function metric(title, value, icon, colour) {
    const badge = el('i', { class: `bg-${colour}`, 'aria-hidden': 'true' });
    // A fixed drawing from the list above, never text from the API
    badge.innerHTML = `<svg viewBox="0 0 24 24"><path d="${ICONS[icon]}"/></svg>`;
    return el('div', { class: 'metric' }, badge, el('div', {}, el('span', { class: 'cap' }, title), el('b', {}, value)));
}
export const memory = (bytes) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)}M` : `${(bytes / 1024).toFixed(1)}K`);
export const duration = (ms) => `${Math.round(ms).toLocaleString()} ms.`;

const heading = (text, small, first) => el('h4', first ? {} : { class: 'rule' }, `${text} `, el('small', {}, small));
const table = (head, rows) => el('div', { class: 'scroll' }, el('table', {},
    el('thead', {}, el('tr', {}, ...head.map((h, i) => el('th', i ? { class: 'num' } : {}, h)))),
    el('tbody', {}, ...rows.map((r) => el('tr', {}, ...r.map((v, i) => el('td', i ? { class: 'num' } : {}, String(v))))))));
const two = (v) => Number(v).toFixed(2);

/** Charts for a training: Studio's graphs if it made any, otherwise from YOLO's output. */
export function trainingCharts(history = [], graphs = []) {
    const shown = graphs.filter((g) => !g.hideInUI && g.data.some((s) => s.values.length));
    if (shown.length) {
        return shown.map((g) => lineChart({ title: g.title, xLabel: g.xLabel || 'Training cycle',
            series: g.data.filter((s) => s.values.length).map((s) => ({ name: s.title, points: s.values.map((v, i) => [i + 1, v]) })) }));
    }
    const series = (names) => names.map(([name, key]) => ({ name, points: history.filter((h) => h[key] !== undefined).map((h) => [h.cycle, h[key]]) })).filter((s) => s.points.length);
    const loss = series([['Box loss', 'box'], ['Outline loss', 'seg'], ['Class loss', 'cls'], ['DFL loss', 'dfl']]);
    const score = series([['mAP@50', 'map50'], ['mAP@50-95', 'map'], ['Precision', 'precision'], ['Recall', 'recall']]);
    return [...(loss.length ? [lineChart({ title: 'Training loss', series: loss })] : []), ...(score.length ? [lineChart({ title: 'Validation scores', series: score })] : [])];
}

/** Fills `root` with the last training's results. `job` is project.lastTraining()'s answer, when known. */
export function renderResults(root, { trained, job, target }) {
    const { manifest, meta } = trained;
    // The camera uses the full model, not Studio's int8 version
    const models = meta?.modelValidationMetrics ?? [];
    const chosen = models.find((m) => m.type === 'float32') ?? models[0];
    // The output belongs to this model only if that job worked
    const log = job && !job.failed && !job.running ? job : undefined;
    const all = log?.classes.find((c) => c.name === 'all');
    const parts = [];
    const segment = manifest.task === 'segment';
    const set = segment ? '(outlines, validation set)' : '(validation set)';
    const studioMap = chosen?.additionalMetrics?.find((m) => m.name === 'mAP@[IoU=50]');
    parts.push(heading('Last training performance', set, true), el('div', { class: 'metrics' },
        metric('mAP@50', two(segment ? manifest.mask_map50 : studioMap?.fullPrecisionValue ?? manifest.map50), 'chart', 'info'),
        ...(all ? [metric('Precision', two(all.precision), 'target', 'success'), metric('Recall', two(all.recall), 'list', 'primary')] : [])));
    if (chosen?.additionalMetrics?.length) {
        parts.push(heading('Metrics', segment ? '(boxes, validation set)' : set), table(['Metric', 'Value'], chosen.additionalMetrics.map((m) => [m.name, m.value])));
    }
    const rows = (log?.classes ?? []).filter((c) => c.name !== 'all');
    // With one class YOLO only prints the "all" row, which is that class
    if (all && !rows.length && manifest.classes.length === 1) rows.push({ ...all, name: manifest.classes[0] });
    if (rows.length) {
        parts.push(heading('Results per class', set), table(['Class', 'Images', 'Objects', 'Precision', 'Recall', 'mAP@50', 'mAP@50-95'],
            rows.map((c) => [c.name, c.images, c.objects, two(c.precision), two(c.recall), two(c.map50), two(c.map)])));
    }
    if (manifest.outlines) {
        const sheet = el('img', { class: 'outlines', alt: 'Training images with the outline of each object' });
        const problem = el('p', { class: 'small' }, 'These outlines were traced from your boxes. If one is wrong, draw its box closer to the object and train again.');
        trained.sheet ??= project.outlineSheet(store.conn, trained).then((blob) => URL.createObjectURL(blob));
        trained.sheet.then((url) => { sheet.src = url; }).catch(() => {
            trained.sheet = undefined;
            sheet.remove();
            problem.textContent = 'The pictures of the outlines could not be loaded.';
        });
        parts.push(heading('Outlines used for training', '(examples)'), sheet, problem);
    }
    const charts = trainingCharts(log?.history, meta?.tensorboardGraphs);
    if (charts.length) parts.push(heading('Training graphs', ''), el('div', { class: 'charts' }, ...charts));
    if (chosen) {
        const device = chosen.onDevicePerformance?.find((d) => d.isDefault) ?? chosen.onDevicePerformance?.[0];
        parts.push(heading('On-device performance', device ? `(${target ?? device.name})` : ''));
        if (device?.hasPerformance) {
            const size = device.eon ?? device.tflite;
            parts.push(el('div', { class: 'metrics' }, metric('Inferencing time', duration(device.latency), 'clock', 'primary'),
                ...(size ? [metric('Peak RAM usage', memory(size.ramRequired), 'memory', 'warning'), metric('Flash usage', memory(size.romRequired), 'chip', 'info')] : [])),
            el('p', { class: 'small' }, /k230/i.test(`${target} ${device.name}`) ? 'Estimated by Edge Impulse for the K230, the processor of HuskyLens 2.'
                : 'Estimated by Edge Impulse for the target device of this project, not for HuskyLens 2.'));
        } else {
            parts.push(el('p', { class: 'small' }, chosen.profilingJobId && !chosen.profilingJobFailed ? 'Edge Impulse is still measuring this model.'
                : device?.profilingError ?? chosen.mcuSupportError ?? 'Edge Impulse has no estimate for this model.'));
        }
    }
    root.replaceChildren(...parts);
}
