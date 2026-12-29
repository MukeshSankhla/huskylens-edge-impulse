# Edge Impulse Extension For HuskyLens 2

Collect photos with a DFRobot HuskyLens 2, train YOLO11n in Edge Impulse, and install the model on the camera.
Collecting and installing both work over USB or WiFi.

| Folder | What it is |
| --- | --- |
| `extension/` | The page shown inside Edge Impulse Studio |
| `helper/` | Runs on your PC: talks to the camera over USB or WiFi, and converts the model |
| `learning-block/` | Edge Impulse custom learning block that trains YOLO11n detection or segmentation |
| `tests/` | Mock camera, mock Edge Impulse API, helper checks, synthetic data, K230 simulator check |

Needs Windows, Python 3.13, a .NET runtime (7 or later), and a USB data cable or the HuskyLens WiFi module.
For WiFi, the camera and PC must be on the same network.

## Set up once

1. Push the learning block (you sign in to Edge Impulse when asked):

   ```powershell
   npm install -g edge-impulse-cli
   cd learning-block
   edge-impulse-blocks init
   edge-impulse-blocks push
   ```

2. Start the helper with `powershell -ExecutionPolicy Bypass -File start.ps1` and leave it running.
3. In your project, open **Extensions → Create your own** and enter:
   - URL `http://localhost:8080/`
   - Location: Project
   - API key role: Admin (needed to start training)
   - Authentication: `api_key_via_postmessage`
   - Visibility: this project only

## Put the page online

You can host the page so people don't register a `localhost` address. The camera still needs the helper on each user's
Windows PC, because a website can't reach a USB cable or a home network. Hosting only replaces step 3's URL.

**Vercel (recommended).** Push this folder to a Git repository, import it in Vercel, and deploy. `vercel.json` publishes
`extension/` only and sends the security headers Edge Impulse asks for.

**GitHub Pages.** Push to `main`, then choose **Settings → Pages → Source: GitHub Actions**. Pages can't send headers, so
other websites could show the page in a frame. Edge Impulse advises using it for demos only.

Then register the https address in Studio with the same settings as above.

In a hosted page, press **Connect helper** in the side panel. A small helper window opens. Allow the website there once,
and keep the window open while you use the camera. Chrome blocks a hosted page inside Studio from reaching this PC
directly, so this window passes the requests on. With the `localhost` address no window is needed.

Allowed websites are saved in `origins.json` in the `HuskyLensEI` folder. Delete the file to remove them all. On GitHub Pages, all sites of one account
share an address, so allowing one allows them all.

## Use it

The extension works with whichever project it is opened in. The side panel shows the project, the connection mode (USB or
WiFi) and the camera's status. For WiFi, open **MCP Service** on the camera, switch it on, and enter the address it shows.

| Page | What it does |
| --- | --- |
| Overview | Project numbers, the next step, and the results of the last trained model |
| Data acquisition | **Project gallery** with bounding boxes. **Capture images** opens a side panel with the device gallery and live capture (WiFi), with auto split, training or test. **Labeling queue** shows how many images are unlabeled and opens them one by one. Label as in Studio: draw, move and resize boxes, undo, zoom, and label suggestions (tracking, YOLOv5, YOLO-Pro) |
| Prepare project | What is ready and missing, **Prepare model** (once all images are labeled), image parameters, generating features, the feature explorer and on-device performance |
| Train Model | Training settings, start and cancel, then scores, results per class, graphs and on-device performance |
| Deployment | Uses the installer already built for the model, or builds one. Installs over USB (**Local Installation**) or by QR code (**Online Installation**) |
| Live classification | Runs the project's model on this PC with live video, without installing it |
| Example Model | A cat and dog model (`helper/sample.zip`) to try live, or to install once it has calibration photos |
| Product info | Pictures, connections, specifications, links and troubleshooting |

The training settings come from `learning-block/parameters.json`. After changing them, run `edge-impulse-blocks push`
again in `learning-block/`. Until then the app shows the settings of the version you pushed last.

## Detection or segmentation

On **Train Model**, choose **Model type**. Detection gives a box around each object. Segmentation gives its outline.

You label with boxes for both. Edge Impulse has no outlines, so for segmentation the training block first traces each object
inside its box with MobileSAM. After training, **Outlines used for training** shows examples to check. If an outline is wrong, draw that box
closer to the object and train again. Tracing makes training take longer.

Edge Impulse's own pages (Model testing, performance) only know boxes, so they get the box part of a segmentation model.
The camera and Live classification use the whole model.

On-device performance is Edge Impulse's estimate for the project's target device, not for HuskyLens 2.

Good to know:

- Live video needs WiFi. USB can only copy photos and models.
- Photos sent straight to the project are 640 × 480 and are not stored on the camera or this PC.
- To get pictures without boxes drawn on them, direct capture and live classification on this PC put the camera back in its main menu.
- If the camera scans a QR code but can't download, allow Python through Windows Firewall when Windows asks.

## Deleting photos

The gallery keeps a copy of every camera photo on this PC. Deleting moves that copy to the Windows Recycle Bin. With the camera
connected by USB you can delete from the camera too, which can't be undone. It has no way to delete over WiFi. Photos already
uploaded to Edge Impulse are never touched.

## Privacy and security

- The helper only answers this PC, and only its own page and websites you allowed in its window. During a QR install it also offers that one model, at a random address, to the
  camera's IP address only, for up to 10 minutes.
- The Edge Impulse key stays in the page and is never sent to the helper.
- With WiFi on, the camera itself shares its photos with everyone on the network, without a password.
  That is how the camera works, so use a network you trust.

## Test without a camera

```powershell
& "$HOME\HuskyLensEI\env\Scripts\python.exe" -X utf8 tests/test_helper.py
```

## Licences

`helper/vendor/onnx2kmodel` is DFRobot's converter (MIT). `extension/studio.js` is from Edge Impulse's examples
(BSD-3-Clause-Clear). `extension/open-sans.woff2` is Open Sans (SIL Open Font License). Ultralytics YOLO, including the weights in `helper/sample.zip`, is AGPL-3.0, and MobileSAM (downloaded when the training block is built) is Apache-2.0: check its terms before using this in a closed product.
