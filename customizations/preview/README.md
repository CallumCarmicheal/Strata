# Strata CRC Windows Preview 1

This patch kit supports an existing **Strata v0.2.44 Windows x64** installation and a prepared **Qwen4 GGUF** model. The binaries target NVIDIA **SM 8.6**. The RTX 3090 was used for the hardware smoke tests.

The preview adds native MP4 to the OpenAI-compatible API, live expert-cache controls, persistent message pins, and the detachable visual browser. It includes the CRC engine and vision reader. Install the stock desktop app separately. [Strata v0.2.44 installer](https://github.com/Niko1221/Strata/releases/tag/v0.2.44)

The preview UI uses system fonts.

## Install

1. Make sure PowerShell 7, Git, `nvidia-smi`, `ffmpeg` and `ffprobe` are available on PATH. Use an NVIDIA driver compatible with the bundled CUDA 13 runtime.
2. Verify the ZIP with `Get-FileHash -Algorithm SHA256` and compare the result with the release's `SHA256SUMS.txt`. Extract the ZIP to a fresh folder.
3. Use stock Strata v0.2.44 to prepare a Qwen4 GGUF model with **Read pictures** enabled. In Models, use **Open settings file** to find that model's JSON file. Close Strata before applying the preview. If an earlier CRC deployment is active, restore it first.
4. Open PowerShell 7 in the extracted folder. Substitute your own installation and settings paths.

```powershell
$install = 'C:\path\to\Strata'
$model = 'C:\path\to\strata-qwen4-model.json'
./Install-Preview.ps1 -Action Install -InstallRoot $install -ModelConfig $model -DryRun
./Install-Preview.ps1 -Action Install -InstallRoot $install -ModelConfig $model
```

Save the **Preview deployment ID** printed by the script. It records the previous app files and model settings below the installation's `.custom-strata` directory. Start Strata and load the selected model.

## Use the preview

- In Models, choose **Max VRAM target** before loading to enable live resizing. **Apply live target** requests a temporary budget. **Recheck VRAM** waits for idle slots and regrows the cache toward its loaded capacity as VRAM becomes available.
- The desktop API typically listens at `http://localhost:47831/v1`. Use the app's active port if you changed it. Check `GET /v1/models` for `architecture.input_modalities` containing `video`.
- Send inline base64 MP4 as a `video_url` part on `POST /v1/chat/completions`. The limit is two clips per request, each up to 16 seconds and 16 MiB. Strata samples at 2 fps and ignores audio.

## Roll back

Close Strata. Run the same script from the extracted folder with the deployment ID you saved. You can also find a copy of the script under `.custom-strata/preview/<deployment ID>` in the installation.

```powershell
$id = '<preview deployment ID>'
./Install-Preview.ps1 -Action Restore -InstallRoot $install -DeploymentId $id -DryRun
./Install-Preview.ps1 -Action Restore -InstallRoot $install -DeploymentId $id
```

The restore checks the recorded app and model files before changing them. Models, conversations, and memories stay in their existing folders. Restore the preview before applying upstream app updates.

The files in `payload.sha256` cover the extracted preview payload. Build provenance for both executables is in `engine/BUILD.json`. [CRC source and build guide](https://github.com/CallumCarmicheal/Strata/tree/crc)
