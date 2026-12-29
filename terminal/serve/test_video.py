import base64
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path

from serve import video
from serve.frontend import openai_to_messages


class Tokenizer:
    def encode(self, text, parse_special):
        return {
            "<|vision_start|>": [248053], "<|vision_end|>": [248054],
            "<|image_pad|>": [248056], "<|video_pad|>": [248057],
            "<0.25 seconds>": [10, 11],
        }[text]


class NativeVideoTest(unittest.TestCase):
    def test_api_normalizes_only_inline_mp4_in_a_user_turn(self):
        item = {"type": "video_url", "video_url": {"url": video.MP4_PREFIX + "AAAA"}}
        request = {"messages": [{"role": "user", "content": [
            {"type": "text", "text": "first"}, item, {"type": "text", "text": "last"}]}]}
        messages, _, _ = openai_to_messages(request)
        self.assertEqual(messages[0]["content"], [
            {"type": "text", "text": "first"}, {"type": "video", "source": video.MP4_PREFIX + "AAAA"},
            {"type": "text", "text": "last"}])
        preview = video.monitor_preview(request)
        self.assertEqual(preview["messages"][0]["content"][1]["video_url"], "[omitted]")
        self.assertEqual(item["video_url"]["url"], video.MP4_PREFIX + "AAAA")
        request["messages"][0]["role"] = "tool"
        with self.assertRaisesRegex(ValueError, "user message"):
            openai_to_messages(request)
        request["messages"][0]["role"] = "user"
        item["video_url"]["url"] = "file:///C:/test.mp4"
        with self.assertRaisesRegex(ValueError, "inline"):
            openai_to_messages(request)

    def test_video_expansion_preserves_still_image_order_and_native_pad_ids(self):
        start, end, image, clip = 248053, 248054, 248056, 248057
        ids = [42, start, clip, end, 43, start, image, end, 44]
        media = [("video", [("pair.sve", 2, 0.25)]), ("image", [("still.sve", 1, None)])]
        result, records = video.expand(ids, media, Tokenizer())
        self.assertEqual(result, [42, 10, 11, start, clip, clip, end, 43, start, image, end, 44])
        self.assertEqual(records, [("pair.sve", 2), ("still.sve", 1)])
        with self.assertRaisesRegex(ValueError, "do not match"):
            video.expand(ids, list(reversed(media)), Tokenizer())

    def test_invalid_base64_and_cancellation(self):
        with self.assertRaisesRegex(ValueError, "base64"):
            video.decode(video.MP4_PREFIX + "!")
        cancelled = threading.Event()
        cancelled.set()
        with self.assertRaises(InterruptedError):
            video.decode(video.MP4_PREFIX + "AAAA", cancelled)

    @unittest.skipUnless(video.available(), "FFmpeg is required for the real MP4 test")
    def test_decodes_distinct_frames_as_a_temporal_pair(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "clip.mp4"
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=red:s=64x64:r=2:d=0.5",
                            "-f", "lavfi", "-i", "color=blue:s=64x64:r=2:d=0.5",
                            "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0", "-an", "-c:v",
                            "mpeg4", str(path)], check=True, timeout=20)
            source = video.MP4_PREFIX + base64.b64encode(path.read_bytes()).decode("ascii")
            pairs = video.decode(source)
        self.assertEqual(len(pairs), 1)
        first, second, timestamp = pairs[0]
        self.assertNotEqual(first, second)
        self.assertEqual(timestamp, 0.25)
