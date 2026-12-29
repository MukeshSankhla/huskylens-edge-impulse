/* deploy.js: the Deployment page. Uses an installer that is already built, or builds one. */
import * as project from './project.js';
import { el } from './studio.js';
import { $, bus, fail, helper, note, onSubmit, store } from './ui.js';
import { build, Installer } from './install.js';

const NEW = 'new';              // value of the "build" choice
let packages = [];
let installer;
let picked = false;             // the user chose something, so don't change it for them

// Says which training an installer came from: project number and the time that model was trained
const source = () => `${store.conn.projectId}-${store.trained?.meta?.created ?? JSON.stringify(store.trained?.manifest)}`;
const sameClasses = (p) => JSON.stringify([...p.classes].sort()) === JSON.stringify([...store.trained.manifest.classes].sort());

/** The best installer for this project: the latest training's, an earlier one's, or one from before sources were kept. */
function bestPackage() {
    if (!store.trained) return undefined;
    return packages.find((p) => p.source === source()) ?? packages.find((p) => p.source?.startsWith(`${store.conn.projectId}-`))
        ?? packages.find((p) => !p.source && sameClasses(p));
}

async function load(pick) {
    packages = (await helper('packages')).packages.filter((p) => p.source !== 'sample');
    draw(pick);
}

function draw(pick) {
    if (!store.state) return;
    const { trained } = store;
    $('deploy-empty').hidden = Boolean(trained);
    $('deploy-main').hidden = !trained && !packages.length;
    const select = $('model-pick');
    const wanted = pick ?? (picked ? select.value : undefined);
    const option = (p) => el('option', { value: p.file }, `${p.app.replaceAll('_', ' ')} (${p.classes.join(', ')})${/-YOLO11n-seg-/.test(p.file) ? ' · segmentation' : ''} · ${new Date(p.built * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`);
    select.replaceChildren(...(trained ? [el('option', { value: NEW }, `Build new: ${trained.manifest.classes.join(', ')} (${trained.manifest.size} × ${trained.manifest.size}${trained.manifest.task === 'segment' ? ', segmentation' : ''})`)] : []), ...packages.map(option));
    const values = [...select.options].map((o) => o.value);
    select.value = values.includes(wanted) ? wanted : bestPackage()?.file ?? values[0] ?? '';
    show();
}
function show() {
    const fresh = $('model-pick').value === NEW;
    $('build-form').hidden = !fresh;
    $('deploy-install').hidden = fresh || !$('model-pick').value;
    const chosen = packages.find((p) => p.file === $('model-pick').value);
    note('build-note', !store.trained || !chosen || chosen.source === source() ? ''
        : 'This installer may not be from the latest training. To install the latest model, choose Build new.');
}

async function buildOwn() {
    note('build-note', 'Downloading the model from Edge Impulse…');
    const blob = await project.downloadTrained(store.conn, store.trained);
    const file = await build({ name: $('name').value, threshold: $('threshold').value, source: source() }, blob, (text) => note('build-note', text));
    await installer.reset();
    await load(file);
    note('build-note', 'Installer ready.', 'good');
}

onSubmit('build-form', 'build-note', buildOwn);
$('model-pick').addEventListener('change', () => {
    picked = true;
    installer.reset();
    show();
});
bus.addEventListener('project', () => {
    // Studio's project name is a better start than "My Model"
    const name = (store.state.name ?? '').replace(/[^A-Za-z0-9 ]+/g, ' ').trim().slice(0, 24).trim();
    if (name && $('name').value === 'My Model') $('name').value = name;
    draw();
});

export async function startDeploy() {
    installer ??= new Installer($('deploy-install'), async () => $('model-pick').value);
    await load().catch((err) => fail('build-note', err));
}
