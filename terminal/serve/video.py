"""Bounded MP4 decoding for the Qwen4 native temporal-pair reader."""
from __future__ import annotations

import base64
import json
import math
import shutil
import subprocess
import tempfile
import time
from collections import deque
from pathlib import Path

from serve import lifeline

MP4_PREFIX = "data:video/mp4;base64,"
MAX_BYTES = 16 << 20
MAX_SECONDS = 16
FPS = 2
MAX_FRAMES = MAX_SECONDS * FPS
MAX_CLIPS = 2
MAX_ROWS = 16384


def available() -> bool:
    return bool(shutil.which("ffmpeg") and shutil.which("ffprobe"))


def monitor_preview(request):
    """Keep clip bytes out of the API monitor without modifying the request."""
    messages = request.get("messages")
    if not isinstance(messages, list):
        return request
    result = []
    for msg in messages:
        content = msg.get("content") if isinstance(msg, dict) else None
        if isinstance(content, list):
            msg = {**msg, "content": [
                {"type": part["type"], "video_url": "[omitted]"}
                if isinstance(part, dict) and part.get("type") in ("video_url", "input_video", "video")
                else part for part in content]}
        result.append(msg)
    return {**request, "messages": result}


def _process(args, cancel, timeout):
    if cancel is not None and cancel.is_set():
        raise InterruptedError()
    try:
        proc = lifeline.popen(args, role="video", stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except FileNotFoundError:
        raise ValueError("native MP4 requires ffmpeg and ffprobe on Strata's PATH") from None
    with proc:
        deadline = time.monotonic() + timeout
        try:
            while True:
                if cancel is not None and cancel.is_set():
                    raise InterruptedError()
                left = deadline - time.monotonic()
                if left <= 0:
                    raise ValueError("MP4 preparation timed out")
                try:
                    stdout, _ = proc.communicate(timeout=min(left, 0.25))
                    break
                except subprocess.TimeoutExpired:
                    continue
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
        if proc.returncode:
            raise ValueError("the MP4 could not be decoded")
        return stdout


def decode(source: str, cancel=None) -> list[tuple[bytes, bytes, float]]:
    if not source.startswith(MP4_PREFIX):
        raise ValueError("video_url requires an inline data:video/mp4;base64, URL")
    data = source[len(MP4_PREFIX):]
    if len(data) > 4 * ((MAX_BYTES + 2) // 3):
        raise ValueError("the MP4 exceeds 16 MiB")
    try:
        raw = base64.b64decode(data, validate=True)
    except ValueError:
        raise ValueError("the MP4 data URL is not valid base64") from None
    if not raw or len(raw) > MAX_BYTES:
        raise ValueError("the MP4 must contain 1 byte to 16 MiB")
    with tempfile.TemporaryDirectory(prefix="strata-mp4-") as directory:
        folder = Path(directory)
        path = folder / "input.mp4"
        path.write_bytes(raw)
        # Pin the demuxer and restrict it to files. No playlists, URLs or user-supplied paths.
        local_mp4 = ["-protocol_whitelist", "file", "-f", "mov", "-enable_drefs", "0"]
        details = _process(["ffprobe", "-v", "error", *local_mp4, "-select_streams", "v:0",
                            "-show_entries", "stream=width,height:format=duration",
                            "-of", "json", str(path)], cancel, 10)
        try:
            metadata = json.loads(details)
            duration = float(metadata["format"]["duration"])
            stream = metadata["streams"][0]
            width, height = int(stream["width"]), int(stream["height"])
        except (ValueError, TypeError, KeyError, IndexError):
            raise ValueError("the MP4 has no readable video track or duration") from None
        if not math.isfinite(duration) or not 0 < duration <= MAX_SECONDS:
            raise ValueError("the MP4 must be at most 16 seconds long")
        if not (0 < width <= 4096 and 0 < height <= 4096):
            raise ValueError("the MP4 frame dimensions must fit within 4096 × 4096")
        _process(["ffmpeg", "-v", "error", "-nostdin", *local_mp4, "-threads", "1",
                  "-i", str(path), "-map", "0:v:0", "-an", "-sn", "-dn", "-filter_threads", "1",
                  "-vf", f"fps={FPS}:round=up,scale=w='min(iw,768)':h='min(ih,768)':force_original_aspect_ratio=decrease",
                  "-frames:v", str(MAX_FRAMES + 1), "-threads", "1", str(folder / "frame-%03d.png")], cancel, 30)
        frames = sorted(folder.glob("frame-*.png"))
        if not frames or len(frames) > MAX_FRAMES:
            raise ValueError("the MP4 must produce 1 to 32 sampled frames")
        return [(frames[i].read_bytes(), frames[min(i + 1, len(frames) - 1)].read_bytes(),
                 (i + min(i + 1, len(frames) - 1)) / (2 * FPS))
                for i in range(0, len(frames), 2)]


def expand(ids, media, tokenizer):
    """Replace template placeholders in order and return ordered SVE records."""
    start, image, video, end = 248053, 248056, 248057, 248054
    by_pad = {image: "image", video: "video"}
    for token, name in ((start, "vision_start"), (image, "image_pad"),
                        (video, "video_pad"), (end, "vision_end")):
        if tokenizer.encode(f"<|{name}|>", parse_special=True) != [token]:
            raise ValueError("this tokenizer does not support native Qwen4 video")
    out, records = [], []
    media = deque(media)
    offset = 0
    for index in range(len(ids) - 2):
        if index < offset or ids[index] != start or ids[index + 1] not in by_pad or ids[index + 2] != end:
            continue
        pad = ids[index + 1]
        if not media or media[0][0] != by_pad[pad]:
            raise ValueError("the prompt and its video or image attachments do not match")
        _, group = media.popleft()
        out.extend(ids[offset:index])
        for path, rows, timestamp in group:
            if timestamp is not None:
                out.extend(tokenizer.encode(f"<{timestamp:.2f} seconds>", parse_special=False))
            out.extend([start, *([pad] * rows), end])
            records.append((path, rows))
        offset = index + 3
    if media:
        raise ValueError("the prompt and its video or image attachments do not match")
    out.extend(ids[offset:])
    return out, records
