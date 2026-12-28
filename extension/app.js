/* app.js: starts the extension. Each page has its own file. */
import { connect, describeError, showStatus } from './studio.js';
import { $, busy, fail, openPage, store } from './ui.js';
import { hosted, linked, openHelper, startLink } from './link.js';
import { startDevice } from './device.js';
import { startData } from './data.js';
import { startPages } from './pages.js';
import './label.js';
import './train.js';
import { startDeploy } from './deploy.js';
import { startLive } from './live.js';
import { startExample } from './example.js';

$('helper-open').addEventListener('click', () => busy($('helper-open'), 'helper-note', async () => openHelper()));

try {
    // In Studio the key and project come from the page that is open there, so there is nothing to choose
    store.conn = await connect();
    $('side').hidden = false;
    $('pages').hidden = false;
    startLive();
    openPage('overview');
    $('helper-box').hidden = !hosted;
    if (hosted) startPages();           // the project can be shown without the helper
    let started = false;
    await startLink(() => {
        $('helper-box').hidden = linked();
        $('device-box').hidden = !linked();
        if (!linked()) return;
        // Independent parts: one failing must not stop the others
        startPages();
        startDeploy();
        startExample().catch((err) => fail('example-note', err));
        startData().catch((err) => fail('gallery-note', err));
        if (!started) startDevice().catch((err) => fail('gallery-note', err));
        started = true;
    });
} catch (err) {
    showStatus(describeError(err));
}
