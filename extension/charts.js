/* charts.js: line charts and the feature explorer, in the colours Studio's own charts use. */
import { el } from './studio.js';

const COLOURS = ['#1f77b4', '#ff7f0e', '#2ca02c', '#d62728', '#9467bd', '#8c564b', '#e377c2', '#7f7f7f', '#bcbd22', '#17becf'];

const svg = (tag, attributes, ...children) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    node.append(...children);
    return node;
};
function niceTicks(min, max, count) {
    const raw = (max - min || 1) / count;
    const power = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 5, 10].map((m) => m * power).find((s) => s >= raw);
    const ticks = [];
    for (let t = Math.ceil(min / step) * step; t <= max + step * 1e-6; t += step) ticks.push(Number(t.toPrecision(10)));
    return ticks;
}
const short = (v) => Number(v.toPrecision(3)).toString();

function legend(names, colours) {
    return el('div', { class: 'keys' }, ...names.map((name, i) => {
        const key = el('span', {}, name);
        key.style.setProperty('--key', colours[i]);
        return key;
    }));
}
function place(tip, figure, event) {
    const box = figure.getBoundingClientRect();
    const x = event.clientX - box.left;
    tip.hidden = false;
    tip.style.top = `${event.clientY - box.top + 12}px`;
    tip.style.left = `${Math.min(x + 12, box.width - tip.offsetWidth)}px`;
}

/** series: [{ name, points: [[x, y], …] }]. All series share one y axis. */
export function lineChart({ title, series, xLabel = 'Training cycle' }) {
    const [W, H, L, R, T, B] = [420, 210, 40, 8, 8, 34];
    const all = series.flatMap((s) => s.points);
    const xs = all.map((p) => p[0]);
    const [x0, x1] = [Math.min(...xs), Math.max(...xs)];
    const top = Math.max(...all.map((p) => p[1]), 1e-9);
    const bottom = Math.min(0, ...all.map((p) => p[1]));
    const yTicks = niceTicks(bottom, top, 4);
    const y1 = Math.max(top, yTicks.at(-1));
    const X = (x) => L + (x1 === x0 ? 0.5 : (x - x0) / (x1 - x0)) * (W - L - R);
    const Y = (y) => H - B - (y - bottom) / (y1 - bottom) * (H - T - B);
    const cross = svg('line', { class: 'cross', y1: T, y2: H - B, visibility: 'hidden' });
    const plot = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${title}. ${series.map((s) => `${s.name}: from ${short(s.points[0][1])} to ${short(s.points.at(-1)[1])}`).join('. ')}` },
        ...yTicks.flatMap((t) => [svg('line', { class: 'grid', x1: L, x2: W - R, y1: Y(t), y2: Y(t) }), svg('text', { x: L - 6, y: Y(t) + 4, 'text-anchor': 'end' }, short(t))]),
        ...niceTicks(x0, x1, 6).filter(Number.isInteger).map((t) => svg('text', { x: X(t), y: H - B + 15, 'text-anchor': 'middle' }, String(t))),
        svg('line', { class: 'axis', x1: L, x2: W - R, y1: Y(bottom), y2: Y(bottom) }),
        svg('text', { x: (L + W - R) / 2, y: H - 3, 'text-anchor': 'middle' }, xLabel),
        cross,
        ...series.map((s, i) => (s.points.length === 1
            ? svg('circle', { cx: X(s.points[0][0]), cy: Y(s.points[0][1]), r: 4, fill: COLOURS[i % COLOURS.length] })
            : svg('polyline', { class: 'line', stroke: COLOURS[i % COLOURS.length], points: s.points.map(([x, y]) => `${X(x)},${Y(y)}`).join(' ') }))));
    const tip = el('div', { class: 'tip' });
    tip.hidden = true;
    const figure = el('figure', { class: 'chart' }, el('figcaption', {}, title), plot, legend(series.map((s) => s.name), COLOURS), tip);
    plot.addEventListener('pointermove', (event) => {
        const box = plot.getBoundingClientRect();
        const at = (event.clientX - box.left) * W / box.width;
        const x = xs.reduce((best, v) => (Math.abs(X(v) - at) < Math.abs(X(best) - at) ? v : best));
        cross.setAttribute('x1', X(x));
        cross.setAttribute('x2', X(x));
        cross.setAttribute('visibility', 'visible');
        tip.replaceChildren(el('b', {}, `${xLabel} ${short(x)}`), ...series.flatMap((s) => {
            const point = s.points.find((p) => p[0] === x);
            return point ? [el('div', {}, `${s.name}: ${short(point[1])}`)] : [];
        }));
        place(tip, figure, event);
    });
    plot.addEventListener('pointerleave', () => {
        tip.hidden = true;
        cross.setAttribute('visibility', 'hidden');
    });
    return figure;
}

/** Scatter plot of features. points: [{ x, y, label, sample }]. */
export function featureExplorer(points, onPick) {
    const [W, H, P] = [720, 400, 14];
    const labels = [...new Set(points.map((p) => p.label))].sort();
    const colour = (label) => COLOURS[labels.indexOf(label) % COLOURS.length];
    const range = (key) => {
        const v = points.map((p) => p[key]);
        const [lo, hi] = [Math.min(...v), Math.max(...v)];
        return [lo, hi === lo ? lo + 1 : hi];
    };
    const [[x0, x1], [y0, y1]] = [range('x'), range('y')];
    const X = (x) => P + (x - x0) / (x1 - x0) * (W - 2 * P);
    const Y = (y) => H - P - (y - y0) / (y1 - y0) * (H - 2 * P);
    const tip = el('div', { class: 'tip' });
    tip.hidden = true;
    const plot = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'group', 'aria-label': `Feature explorer with ${points.length} images` },
        ...[0, 1, 2, 3, 4].flatMap((i) => [svg('line', { class: 'grid', x1: P + i * (W - 2 * P) / 4, x2: P + i * (W - 2 * P) / 4, y1: 0, y2: H }), svg('line', { class: 'grid', x1: 0, x2: W, y1: P + i * (H - 2 * P) / 4, y2: P + i * (H - 2 * P) / 4 })]));
    const figure = el('figure', { class: 'chart' }, plot, legend(labels, labels.map(colour)), tip);
    for (const p of points) {
        const dot = svg('circle', { class: 'point', cx: X(p.x), cy: Y(p.y), r: 5, fill: colour(p.label), tabindex: 0, role: 'button', 'aria-label': `${p.sample?.name ?? 'Image'}, ${p.label}` });
        const pick = () => {
            plot.querySelector('.on')?.classList.remove('on');
            dot.classList.add('on');
            onPick(p);
        };
        dot.addEventListener('click', pick);
        dot.addEventListener('keydown', (e) => { if (e.key === 'Enter') pick(); });
        dot.addEventListener('pointermove', (e) => {
            tip.replaceChildren(el('b', {}, p.label), el('div', {}, p.sample?.name ?? ''));
            place(tip, figure, e);
        });
        dot.addEventListener('pointerleave', () => { tip.hidden = true; });
        plot.append(dot);
    }
    return figure;
}
