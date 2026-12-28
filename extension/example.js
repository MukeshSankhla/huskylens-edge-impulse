/* example.js: the cat and dog model that comes with the extension. */
import { $, helper, note, send } from './ui.js';
import { build, Installer } from './install.js';
import { LivePanel } from './live.js';

let file;               // the example's installer, once built

let started = false;
export async function startExample() {
    if (started) return;
    started = true;
    new LivePanel($('example-live'), () => ({ key: 'sample', load: () => send('live/model?sample=1') }));
    new Installer($('example-install'), async (show) => {
        file ??= (await helper('packages')).packages.find((p) => p.source === 'sample')?.file;
        file ??= await build({ sample: 1, name: 'Cat and Dog', threshold: 0.5 }, undefined, show);
        return file;
    });
    const { installable } = await helper('sample');
    if (!installable) {
        $('example-install').hidden = true;
        note('example-note', 'Installing it on the camera is not available yet: the example still needs cat and dog photos to calibrate the model. Live classification works.');
    }
}
