# Strata customizations for Windows

The supported app is Strata `0.2.47` at tag `v0.2.47`. The Harness is `0.2.1-alpha.3` from commit `571902028a75c64c1d767f4ae5fd099485f0ddf0`. The app installer supplies the desktop shell and engine components. This workflow builds the host and UI with the existing npm lockfile. Use Windows PowerShell 7, Git, and Node 24 through `fnm`. [Official release](https://github.com/Niko1221/Strata/releases/tag/v0.2.47)

## Use the features

Custom builds show `v0.2.47-crc` in the window title and in Settings. The updater still uses `0.2.47`.

- Select **Protect** in the composer, or start a plain-text prompt with `/nocompact` on its own line. The modifier is stripped before saving and sending. Use the pin beside a message to change its protection after sending. Open the list beside **Protect** to see pinned messages and approximate token counts.
- Select **Open browser in separate window** in the visual browser toolbar. The embedded preview stays visible and live beside it, with the virtual cursor and click markers. Select **Hide separate browser window** to minimize the Chrome window. **Close browser** ends that chat's browser session.

- Settings > Tools > **Only read files** narrows **Read and change files** to the read and read image tools. **Run commands** can still change files while it is on.
- Supported CUDA Qwen4 GGUF models, including custom imports, offer **Native engine settings → Serving → Concurrent requests**. Choose 1, 2, 4, or 8, save, and reload the model. Leave Loop off. Each request has its own context limit and uses additional memory. The engine can start with fewer slots if memory is tight.
- For a Qwen4 GGUF on one dedicated NVIDIA GPU, choose **Computer use → Max VRAM target** and enter a startup memory budget in GiB. For example, 16 GiB on a 24 GiB GPU asks the engine's automatic expert cache to leave at least 8 GiB aside. Actual usage can vary as inference and GPU image reading allocate buffers. Choose either preset and reload to return to the saved expert cache and reserve.
- After loading with a maximum, use **Live target (GiB)** to resize the elastic expert cache up to that ceiling. Zero asks the engine to release all cache segments it can. The server queues new inference requests during a resize and lets requests it already admitted finish. When free GPU memory falls to 2 GiB, Strata queues a cache release and checks again when idle. It skips the release if enough VRAM is free by then. Use the live target to grow the cache again. The fixed model buffers and context stay loaded.
- The patched Windows CUDA engine retries with a smaller segmented expert cache if its first startup allocation leaves too little VRAM free. Live resizing can grow back to the cache size the engine successfully opened at startup. The engine can still start without a cache when no tested size fits.
- Click **Recheck VRAM** after another program releases GPU memory. The next idle window measures free VRAM and tries to grow the expert cache toward its capacity for the current model load, leaving at least 2 GiB of current headroom in the growth budget.
- While a chat is compacted, the **Compaction** tab in the right sidebar shows the summary as the model writes it. Reasoning appears there too when the model produces any. Strata turns it off for summaries on models that support that. Set `STRATA_COMPACTION_REASONING=on` before starting Strata to keep it.
- A dashed line in the chat marks where older messages were compacted. Select it to read the summary the model now has instead. It is read from the Harness session log, so it also appears for compactions made before this build.
- The model server answers two more questions for API clients (feature `Api`). With several slots, a streamed chat request with `"return_progress": true` gets the same `prompt_progress` numbers as with one slot, for its own prompt. `GET /v1/models` says `"reasoning": {"can_disable": true}` when `"reasoning_effort": "none"` really turns thinking off, `false` for Muse, and nothing when that is not known.

New user pins are identified by the durable Harness prompt request ID. Later changes are stored beside the host's agent data in `context-protection.json`. A reply pin protects its underlying assistant messages and associated tool results as a unit. The patched selector chooses balanced spans between protected nodes, and rechecks protection before committing a replacement. The pinned nodes stay in their original positions and count toward the Harness's existing request meter. The panel estimates text size separately. Actual provider token usage and tool results can make the effective cost higher.

You can also pin a message that a summary has already replaced. The Harness log keeps every original, and the patched `deriveMessages` in `dsh-session` builds each request from the surface: at a compaction summary it first sends the pinned originals that summary covers, word for word and in log order, then the summary itself. Pins are read again for every request, so pinning or unpinning a summarized message applies to the next message, and nothing is written to the log. The summary can still mention a pinned message, so its content can appear twice. A tool result the pruner shortened stays shortened until a summary replaces it; then the pinned original is sent. History lookup for existing pins is limited to the latest 200 messages. New protected sends require an idle agent chat and plain text. Changing the workspace or picture capability can require a new Harness session, so the host asks you to unpin first.

The stock Strata compaction plugin wraps the pressure path. Manual compaction calls the range selector and transaction directly, so the wrapper alone cannot protect every path. The dependency patch also covers the tool-result pruner. The separate Context Manager plugin's Keep option applies to one operation. [DeepSeek Harness source](https://github.com/deepseek-ai/deepseek-harness/tree/571902028a75c64c1d767f4ae5fd099485f0ddf0) · [Context Manager behavior](https://github.com/SkanderBog/dsh-context-manager#preview-lifecycle)

The separate browser window uses the same Chrome instance, temporary profile, and debugging connection. Automation keeps targeting Strata's original tab. While detached, the session keeps its window open past the normal idle timeout. Closing the active tab or Chrome ends the Strata browser session. Reopening after a close or crash starts a new temporary profile. Browser sessions still follow Strata's limit on concurrent visual browsers. The detached mode is enabled only for the Windows build that selects it.

## Verify, build, and deploy

Run the commands from the repo root. Use the path to the official app installation and a new staging directory outside it. Pass `-Feature Context`, `-Feature Browser` or `-Feature Api` to build and deploy just that feature.

```powershell
$app = 'N:\ai\Strata'
$stage = Join-Path $env:TEMP 'strata-0247-custom-stage'
./customizations/CustomStrata.ps1 -Action Test -InstallRoot $app
./customizations/CustomStrata.ps1 -Action Build -InstallRoot $app -StageRoot $stage -Feature Context,Browser,Api
./customizations/CustomStrata.ps1 -Action Apply -InstallRoot $app -StageRoot $stage -Feature Context,Browser,Api -DryRun
```

`Test` checks the app version and the pinned Harness separately, including package versions, original and patched SHA-256 hashes, and a forward or reverse `git apply --check`. A changed version or file hash requires review and testing before updating the manifest. `Build` copies the Harness into staging before applying its patch. The originals are preserved in the official bundle and in each deployment backup. [Compatibility manifest](/N:/Programming/Strata/MyStrata/customizations/manifest.json) · [Harness patch](/N:/Programming/Strata/MyStrata/customizations/patches/context-protection-v1.patch)

An official update can leave the CRC `video.py` module beside stock server files. Deployment can reuse that module when its checksum matches the staged build. Rollback preserves the pre-existing copy.

After the dry run passes, close Strata and repeat `Apply` without `-DryRun`. Save the deployment ID. The script records the source commit, patch digest, feature selection, original hashes, and timestamp under the installation's `.custom-strata` directory. It verifies the staged payload before replacing resources. An interrupted apply can be recovered through `Restore` with the recorded ID. Apply and restore touch the host, three Harness modules and, with `Api`, `control/serve/server.py`, `control/serve/frontend.py` and the added `control/serve/video.py`. The manifest pins the official files it may replace. Refresh those hashes after merging an updated release. Your data, model directory, desktop executable, and official updater are outside the replacement set.

If Windows prevents renaming the host directory, the script makes and verifies a full copy of the original host first. It then replaces the files individually and uses the same deployment record to restore them if interrupted.

```powershell
./customizations/CustomStrata.ps1 -Action Restore -InstallRoot $app -DeploymentId '<deployment ID>' -DryRun
./customizations/CustomStrata.ps1 -Action Restore -InstallRoot $app -DeploymentId '<deployment ID>'
```

## Native MP4 for a headless Qwen4 API

The Windows NVIDIA Qwen4 GGUF build accepts a `video_url` part in a user turn on `POST /v1/chat/completions`. Send an inline MP4 data URL, such as the object below, alongside a text part. Audio is ignored. The API accepts up to two clips per request, each up to 16 MiB and 16 seconds, and samples at 2 fps. `GET /v1/models` lists `video` when the route is available.

```json
{"type":"video_url","video_url":{"url":"data:video/mp4;base64,<MP4 bytes encoded as base64>"}}
```

Use the `q4_lite` build of `strata.exe` and the matching build of `strata-vision.exe` from this branch. Configure the engine with the `cuda-compile` preset under `engine`, add `-DSTRATA_GEOMETRY=q4_lite`, and select the CUDA architecture of the local GPU (`86-real` on an RTX 3090). Configure `terminal/tools/vision` with `-DSTRATA_VISION_CUDA=ON` and build `strata-vision` with the same toolkit and architecture. Keep the matching CUDA DLLs next to the executables and put `ffmpeg` and `ffprobe` on the server's PATH.

Copy the prepared model config. Set `exe` and `vision.exe` in the copy to the two new executables, set `vision.video` to `true`, and keep the existing model, mmproj, context, and parallel settings. Start Serve from this checkout's `terminal` directory using that copied config.

```powershell
python -m serve.server --engine strata --config $modelConfig --host 127.0.0.1 --port 18659 --offline
```

The Qwen vision tower's two temporal patch taps and native video pad handling are based on the [upstream video patch](https://github.com/Niko1221/Strata/pull/8095).

## Test and update

```powershell
$env:STRATA_HARNESS_DIR = Join-Path $stage 'harness'
$env:STRATA_TEST_DETACHABLE_BROWSER = '1'
node --test app/host/tests/context-protection.test.mjs app/host/tests/agent-host.test.mjs app/host/tests/visual-browser.test.mjs
./customizations/Test-Deployment.ps1 -OriginalHarness (Join-Path $app 'harness') -OriginalControl (Join-Path $app 'control') -StageRoot $stage
```

The context tests run a real Harness against a scripted model endpoint. They compare the full protected text after compaction and restart. The browser test drives a real Chromium browser over the same connection across mode changes. The deployment tests operate on scratch files. Run the full repository checks before merging. [Repository checks](/N:/Programming/Strata/MyStrata/.github/CONTRIBUTING.md#run-the-whole-check-before-you-merge)

To smoke-test both features with the shipped Node and Harness, deploy both to a scratch copy of the official app under `%TEMP%` and run `node customizations/smoke-packaged.mjs <scratch-install> --host-only`. The test uses a local scripted model and a temporary profile. Removing `--host-only` also starts the native window, which must be able to reserve and bind its local port.

Before an official update, restore the custom deployment and confirm its integrity. Update using the normal installer or app updater, then check out the corresponding tag and cherry-pick the customization commits. Review the new app's compaction and browser code for built-in equivalents. Drop an obsolete patch only after the relevant tests pass. Refresh package identities and hashes from the official bundle, then rerun the build, regression suite, and dry run before deploying. Smoke test with a disposable chat and a local page before using your existing conversations.
