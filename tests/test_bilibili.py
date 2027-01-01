"""Offline worker tests. Run with python3 -I tests/test_bilibili.py on Linux."""
from contextlib import redirect_stdout
from io import BytesIO, StringIO
from pathlib import Path
import os
import runpy
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

SCRIPT = Path(__file__).resolve().parents[1] / "src/video/bilibili.py"
URL = "https://www.bilibili.com/video/BV1xx411c7mD?p=1"


class BilibiliWorker(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(directory.name)
        self.addCleanup(os.umask, os.umask(0o077))

    def worker(self, url=URL):
        # Keep the process-level limits and audit hook local to this test.
        with patch.object(sys, "argv", [str(SCRIPT), url, "1000", "/ffmpeg"]), \
             patch("resource.setrlimit"), patch("sys.addaudithook") as hook:
            self.hook = hook
            runpy.run_path(str(SCRIPT))

    def test_short_link_and_network_policy(self):
        with patch("http.client.HTTPSConnection") as conn, redirect_stdout(StringIO()) as output:
            response = conn.return_value.getresponse.return_value
            response.status = 302
            response.getheader.return_value = URL
            with self.assertRaises(SystemExit):
                self.worker("https://b23.tv/abc")
            self.assertEqual(output.getvalue().strip(), URL)
            conn.return_value.request.assert_called_once()
            response.status = 200
            with self.assertRaisesRegex(ValueError, "redirect"):
                self.worker("https://b23.tv/abc")
        guard = self.hook.call_args.args[0]
        guard("socket.getaddrinfo", ("CDN.BILIVIDEO.COM.", "443"))
        for event, args in [
            ("urllib.Request", ("http://www.bilibili.com/",)),
            ("socket.getaddrinfo", ("www.bilibili.com.example.test", 443)),
            ("socket.getaddrinfo", ("www.bilibili.com", 80)),
            ("socket.connect", (None, ("127.0.0.1", 443))),
            ("socket.connect", (None, ("::1", 443))),
            ("socket.connect", (None, ("169.254.169.254", 443))),
            ("socket.connect", (None, ("224.0.0.1", 443))),
        ]:
            with self.subTest(args=args), self.assertRaises(PermissionError):
                guard(event, args)

    def download(self, info, body):
        yt = MagicMock()
        instance = yt.YoutubeDL.return_value.__enter__.return_value
        handlers = {"Urllib": MagicMock(), "CurlCFFI": MagicMock()}
        instance._request_director.handlers = handlers
        instance.extract_info.return_value = info
        body.headers = {}
        with patch.dict(sys.modules, {"yt_dlp": yt, "yt_dlp.extractor.bilibili": MagicMock()}), \
             patch("urllib.request.urlopen", return_value=body), patch("os.execv") as execute:
            self.worker()
        self.assertEqual(list(handlers), ["Urllib"])
        return execute.call_args.args[1]

    def test_limits_and_mux(self):
        info = {"url": "https://cdn.bilivideo.com/track.mp4"}
        for invalid in [dict(info, is_live=True), {"_type": "playlist"}]:
            with self.assertRaisesRegex(ValueError, "recording"):
                self.download(invalid, BytesIO())
        with self.assertRaisesRegex(ValueError, "too large"):
            self.download(info, BytesIO(b"x" * 981))
        Path("track0").unlink(missing_ok=True)
        args = self.download(info, BytesIO(b"media"))
        self.assertEqual(Path("track0").read_bytes(), b"media")
        self.assertIn("0:a?", args)
        self.assertIn("file", args)
        self.assertNotIn(info["url"], args)


if __name__ == "__main__":
    unittest.main()
