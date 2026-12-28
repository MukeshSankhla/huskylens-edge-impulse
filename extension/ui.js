/* ui.js: small helpers shared by all pages. */
import { describeError, el } from './studio.js';
import { hosted, linked, request } from './link.js';

export const $ = (id) => document.getElementById(id);
const node = (x) => (typeof x === 'string' ? $(x) : x);     // most helpers take an id or an element
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const plural = (n, word = 'photo') => `${n} ${word}${n === 1 ? '' : 's'}`;
export const percent = (x) => `${(x * 100).toFixed(1)}%`;
export const showDate = (text) => new Date(text).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });

/** What the pages share: project.inspect(), project.findTrained() and project.lastTraining(). */
export const store = { conn: undefined, state: undefined, trained: undefined, job: undefined };

/** Events: "project" (store changed), "job" (last training read), "device" (camera connection changed), "page" (another page opened). */
export const bus = new EventTarget();
export const emit = (name) => bus.dispatchEvent(new Event(name));

export function note(id, message, tone = '') {
    node(id).textContent = message;
    node(id).className = `note ${tone}`;
}
export const fail = (id, err) => note(id, describeError(err), 'bad');

/** Calls the helper on this PC. */
export async function helper(path, init) {
    if (!linked()) throw new Error('Connect the helper in the side panel first.');
    let res;
    try {
        res = await request(path, init);
    } catch (err) {
        if (hosted) throw err;
        throw new Error('The HuskyLens helper on this PC is not running. Start it, then try again.');
    }
    if (!(res.headers.get('Content-Type') || '').includes('json')) return res;
    const body = await res.json();
    if (body.error && path !== 'job') throw new Error(body.error);
    return body;
}
export const send = (path, body) => helper(path, { method: 'POST', body });
export const query = (values) => new URLSearchParams(values);

/** Runs one action with its button disabled, and shows any error in the given note. */
export async function busy(button, noteId, work) {
    button.disabled = true;
    try {
        await work();
    } catch (err) {
        fail(noteId, err);
    } finally {
        button.disabled = false;
    }
}
export const onClick = (id, noteId, work) => node(id).addEventListener('click', () => busy(node(id), noteId, work));
export const onSubmit = (id, noteId, work) => $(id).addEventListener('submit', (event) => {
    event.preventDefault();
    busy($(id).querySelector('[type="submit"]'), noteId, work);
});

// ---- Pages and tabs

export let page;
export function openPage(name) {
    page = name;
    for (const section of document.querySelectorAll('[id^="page-"]')) section.hidden = section.id !== `page-${name}`;
    for (const button of document.querySelectorAll('nav [data-page]')) {
        if (button.dataset.page === name) button.setAttribute('aria-current', 'page');
        else button.removeAttribute('aria-current');
    }
    document.querySelector('main').scrollTop = 0;
    emit('page');
}
for (const button of document.querySelectorAll('[data-page]')) button.addEventListener('click', () => openPage(button.dataset.page));

for (const list of document.querySelectorAll('[role="tablist"]')) {
    const tabs = [...list.querySelectorAll('[role="tab"]')];
    const choose = (tab, focus) => {
        for (const t of tabs) {
            const on = t === tab;
            t.setAttribute('aria-selected', on);
            t.tabIndex = on ? 0 : -1;
            $(t.getAttribute('aria-controls')).hidden = !on;
        }
        if (focus) tab.focus();
        emit('page');
    };
    list.choose = choose;
    for (const [i, tab] of tabs.entries()) {
        tab.addEventListener('click', () => choose(tab));
        tab.addEventListener('keydown', (e) => {
            const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
            if (step) choose(tabs[(i + step + tabs.length) % tabs.length], true);
        });
    }
    choose(tabs[0]);
}
export const chooseTab = (id) => $(id).closest('[role="tablist"]').choose($(id));
/** Whether an element is on the open page and tab. */
export const isOpen = (id) => !node(id).closest('[hidden]');

// ---- Live pictures

/** Shows pictures one after another in an <img> until stopped. `next` returns a picture Blob. */
export class LiveView {
    constructor(imageId, emptyId, next, onError) {
        Object.assign(this, { image: node(imageId), empty: node(emptyId), next, onError, run: 0, on: false });
    }

    async start() {
        if (this.on) return;
        this.on = true;
        const run = ++this.run;
        let last;
        let misses = 0;
        try {
            while (run === this.run) {
                if (document.hidden) {
                    await sleep(250);
                    continue;
                }
                let blob;
                try {
                    blob = await this.next();
                    misses = 0;
                } catch (err) {
                    if (++misses > 2) throw err;        // WiFi drops a picture now and then
                    await sleep(300);
                    continue;
                }
                if (run !== this.run) break;
                const url = URL.createObjectURL(blob);
                this.image.src = url;
                this.image.hidden = false;
                this.empty.hidden = true;
                if (last) URL.revokeObjectURL(last);
                last = url;
                await sleep(20);
            }
        } catch (err) {
            if (run === this.run) {
                this.stop();
                this.onError(err);
            }
        } finally {
            if (last) URL.revokeObjectURL(last);
        }
    }

    stop(message) {
        this.run++;
        this.on = false;
        this.image.hidden = true;
        this.empty.hidden = false;
        if (message) this.empty.textContent = message;
    }
}

export const studioLink = (path) => `${store.conn.studioHost}/studio/${store.conn.projectId}/${path}`;
// Studio's frame doesn't let the page change Studio's own tab, so all these links share one other tab
export const linkButton = (path, text) => el('a', { class: 'button plain', href: studioLink(path), target: 'ei-studio' }, text);
