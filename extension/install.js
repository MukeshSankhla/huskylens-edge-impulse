/* install.js: puts an installer on the camera, over USB or by QR code. Used by Deployment and Example Model. */
import { $, fail, helper, note, onClick, query, send, sleep } from './ui.js';
import { check, device, reachWifi } from './device.js';

const plain = (text) => text.replace(/[_\s]+/g, ' ').toLowerCase();
/** The camera's own spelling of the app name ("My Model" for My_Model), or undefined if it isn't installed. */
const findInstalled = async (name) => (await helper('models')).models.find((m) => plain(m) === plain(name));
let sharing;            // the installer whose QR code is open: the helper shares one at a time

export class Installer {
    /** getPackage returns the file name to install, and may build it first (it gets a function to show progress). */
    constructor(root, getPackage) {
        root.append($('install-template').content.cloneNode(true));
        for (const node of root.querySelectorAll('[data-el]')) this[node.dataset.el] = node;
        Object.assign(this, { getPackage, run: 0 });
        onClick(this.usb, this.usbNote, () => this.copy());
        onClick(this.show, this.qrNote, () => this.share());
        onClick(this.hide, this.qrNote, async () => {
            await this.close();
            note(this.qrNote, '');
        });
        onClick(this.open, this.qrNote, async () => {
            const model = await findInstalled(this.name);
            if (!model) throw new Error('The camera has not finished installing it yet.');
            await send(`open?${query({ model })}`);
            note(this.qrNote, `${model} is running on the camera.`, 'good');
        });
    }

    async copy() {
        await check('usb');
        if (!device.usb.connected) throw new Error(device.usb.error || 'Connect the camera by USB first.');
        const file = await this.getPackage((text) => note(this.usbNote, text));
        note(this.usbNote, 'Copying to the camera…');
        await send(`usb-install?${query({ package: file })}`);
        note(this.usbNote, 'Copied. On the camera, open Model Installation → Local Installation to finish.', 'good');
    }

    async share() {
        await reachWifi();
        const file = await this.getPackage((text) => note(this.qrNote, text));
        if (sharing && sharing !== this) await sharing.close();
        sharing = this;
        const run = ++this.run;
        this.name = file.split('-YOLO')[0];
        this.open.hidden = true;
        // If the name is there already, its presence later proves nothing. Without MCP Service we can't tell either.
        const before = !device.wifi.mcp || Boolean(await findInstalled(this.name));
        await send(`share?${query({ package: file })}`);
        const image = await (await helper('share/qr')).blob();
        if (this.qr.src) URL.revokeObjectURL(this.qr.src);
        this.qr.src = URL.createObjectURL(image);
        this.qr.hidden = this.hide.hidden = false;
        this.watch(run, before).catch((err) => run === this.run && fail(this.qrNote, err));
    }

    async watch(run, before) {
        const started = Date.now();
        let downloadedAt;
        while (run === this.run) {
            const share = await helper('share');
            if (run !== this.run) return;
            if (share.state === 'downloaded') {
                downloadedAt ??= Date.now();
                this.qr.hidden = true;
                if (!before && !(await findInstalled(this.name))) {
                    note(this.qrNote, Date.now() - downloadedAt < 60000 ? 'The camera has the model and is installing it…'
                        : 'The camera downloaded the model. Check its screen to see whether the installation finished.');
                } else {
                    note(this.qrNote, before ? 'Downloaded. Wait until the camera says the installation is finished.' : 'Installed on the camera.', 'good');
                    this.open.hidden = !device.wifi.mcp;
                    this.hide.hidden = true;
                    this.run++;
                    return void send('share/stop').catch(() => {});
                }
            } else if (share.state === 'stopped' || share.state === 'none') {
                await this.close();
                return note(this.qrNote, 'The QR code expired. Show it again when you are ready to scan.');
            } else {
                const wait = `Waiting for the camera to scan the code. It works for ${Math.ceil(share.seconds_left / 60)} more min.`;
                note(this.qrNote, Date.now() - started < 45000 ? wait
                    : `${wait} If the camera scanned it but can't download, allow Python through Windows Firewall when Windows asks.`);
            }
            await sleep(1500);
        }
    }

    async close() {
        this.run++;
        this.qr.hidden = this.hide.hidden = this.open.hidden = true;
        if (sharing !== this) return;
        sharing = undefined;
        await send('share/stop').catch(() => {});
    }

    /** Forgets messages about the model chosen before. */
    async reset() {
        await this.close();
        note(this.usbNote, '');
        note(this.qrNote, '');
    }
}

/** Builds an installer with the helper. Returns its file name. */
export async function build(params, body, show) {
    await send(`build?${query(params)}`, body);
    for (;;) {
        const job = await helper('job');
        if (job.state === 'failed') throw new Error(job.error);
        if (job.state === 'done') return job.package;
        show(`${job.log.at(-1) ?? 'Preparing'}…`);
        await sleep(1000);
    }
}
