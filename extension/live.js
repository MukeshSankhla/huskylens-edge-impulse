/* live.js: live classification. Streams the camera and runs a model on this PC, without installing it. */
import * as project from './project.js';
import { el } from './studio.js';
import { $, bus, busy, fail, helper, isOpen, LiveView, note, query, send, store } from './ui.js';
import { activity, liveProblem, liveReady, needLive } from './device.js';
import { boxElement, outlineElement } from './samples.js';

let loaded;             // which model the helper has ready: { key, classes }

export class LivePanel {
    /** getModel returns { key, load }: load gives the helper the model and returns its answer. */
    constructor(root, getModel) {
        root.append($('live-template').content.cloneNode(true));
        for (const node of root.querySelectorAll('[data-el]')) this[node.dataset.el] = node;
        Object.assign(this, { getModel, on: false, pace: [] });
        this.live = new LiveView(this.view, this.empty, () => this.next(), (err) => {
            this.stop();
            fail(this.note, err);
        });
        this.start.addEventListener('click', () => {
            if (this.on) this.stop();
            else busy(this.start, this.note, () => this.begin());
        });
        this.conf.addEventListener('input', () => { this.confValue.textContent = `${this.conf.value}%`; });
        for (const name of ['page', 'device', 'project']) bus.addEventListener(name, () => this.update());
        this.update();
    }

    async begin() {
        needLive();
        const { key, load } = this.getModel();
        if (loaded?.key !== key) {
            note(this.note, 'Loading the model…');
            loaded = { key, classes: (await load()).classes };
        }
        note(this.note, `Looking for: ${loaded.classes.join(', ')}.`);
        this.on = true;
        this.pace = [];
        activity.add('live-run');
        this.start.textContent = 'Stop';
        this.empty.textContent = 'Waiting for the first image…';
        this.live.start();
    }

    stop() {
        this.on = false;
        activity.delete('live-run');
        this.live.stop();
        this.boxes.replaceChildren();
        this.found.replaceChildren();
        this.speed.textContent = '';
        this.start.textContent = 'Start';
        note(this.note, '');
        this.update();
    }

    /** Leaving the page or losing WiFi ends the stream. */
    update() {
        const ready = liveReady();
        this.start.disabled = !ready;
        if (this.on && (!ready || !isOpen(this.start))) return this.stop();
        if (!this.on) this.empty.textContent = ready ? 'Press Start to see live results' : liveProblem();
    }

    async next() {
        const result = await helper(`live?${query({ threshold: this.conf.value / 100 })}`);
        if (this.on) this.draw(result);
        return new Blob([Uint8Array.from(atob(result.image), (c) => c.charCodeAt(0))], { type: 'image/jpeg' });
    }

    draw({ boxes, ms }) {
        const percent = (b) => `${Math.round(b.score * 100)}%`;
        this.boxes.replaceChildren(...boxes.filter((b) => b.outline).map(outlineElement), ...boxes.map((b) => boxElement(b, `${b.label} ${percent(b)}`)));
        this.found.replaceChildren(...(boxes.length ? boxes.map((b) => el('tr', {}, el('td', {}, b.label), el('td', { class: 'num' }, percent(b))))
            : [el('tr', {}, el('td', { colspan: 2 }, 'Nothing above the threshold'))]));
        const now = performance.now();
        this.pace = [...this.pace.filter((t) => now - t < 3000), now];
        const rate = this.pace.length > 1 ? (this.pace.length - 1) * 1000 / (now - this.pace[0]) : 0;
        this.speed.textContent = `${rate.toFixed(1)} images per second. Inferencing on this PC: ${ms} ms.`;
    }
}

export function startLive() {
    const root = $('live-panel');
    const panel = new LivePanel(root, () => {
        const { trained, state, conn } = store;
        return {
            key: `project-${trained.meta?.created ?? JSON.stringify(trained.manifest)}`,
            load: async () => send(`live/model?${query({ name: state.name ?? 'Project model' })}`, await project.downloadTrained(conn, trained)),
        };
    });
    const show = () => {
        $('live-empty').hidden = Boolean(store.trained);
        root.hidden = !store.trained;
        panel.update();
    };
    bus.addEventListener('project', show);
    root.hidden = true;
}
