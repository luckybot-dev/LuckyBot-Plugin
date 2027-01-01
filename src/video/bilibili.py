"""Isolated yt-dlp worker. Receives only a canonical public URL and byte budget."""
import http.client
import ipaddress
import os
import resource
import sys
import urllib.request
from urllib.parse import urlsplit

url, budget, ffmpeg = sys.argv[1:]
os.umask(0o077)
remaining = int(budget)
resource.setrlimit(resource.RLIMIT_FSIZE, (remaining, remaining))
remaining = int(remaining * 0.98)  # reserve space for MP4 headers within the hard cap
domains = ("bilibili.com", "bilivideo.com", "bilivideo.cn", "biliapi.net", "biliapi.com", "b23.tv")


# Only use the stdlib HTTP stack. Check DNS requests and the actual destination
# of every connection, including extractor requests and redirects.
def guard(event, args):
    if event == "urllib.Request" and urlsplit(args[0]).scheme != "https":
        raise PermissionError("unexpected video protocol")
    if event == "socket.getaddrinfo":
        host, port = args[:2]
        host = host.rstrip(".").lower()
        if port not in (443, "443") or not any(host == d or host.endswith("." + d) for d in domains):
            raise PermissionError("unexpected video host")
    if event == "socket.connect":
        ip, port = args[1][:2]
        addr = ipaddress.ip_address(ip)
        if port != 443 or not addr.is_global or addr.is_multicast:
            raise PermissionError("unexpected video address")


sys.addaudithook(guard)
if urlsplit(url).hostname == "b23.tv":
    conn = http.client.HTTPSConnection("b23.tv", timeout=10)
    conn.request("GET", urlsplit(url).path, headers={"User-Agent": "Mozilla/5.0"})
    response = conn.getresponse()
    if response.status not in (301, 302, 303, 307, 308):
        raise ValueError("not a redirect")
    print(response.getheader("Location"))
    conn.close()
    sys.exit(0)

import yt_dlp
from yt_dlp.extractor.bilibili import BiliBiliIE

# Do not delegate redirects to a generic extractor or network input to ffmpeg.
opts = dict(quiet=True, cachedir=False, noplaylist=True, socket_timeout=15,
            retries=1, extractor_retries=1, proxy="", fixup="never",
            format="bv[height<=720][ext=mp4][protocol=https]+ba[ext=m4a][protocol=https]/b[ext=mp4][protocol=https]/bv[height<=720][ext=mp4][protocol=https]")
with yt_dlp.YoutubeDL(opts, auto_init=False) as ydl:
    # Optional curl handlers could bypass Python socket checks.
    handlers = ydl._request_director.handlers
    for key in list(handlers):
        if key != "Urllib":
            handlers.pop(key).close()
    ydl.add_info_extractor(BiliBiliIE())
    info = ydl.extract_info(url, download=False, ie_key=BiliBiliIE.ie_key())
    if info.get("_type", "video") != "video" or info.get("is_live"):
        raise ValueError("expected one recording")
    tracks = info.get("requested_formats") or [info]
    if len(tracks) not in (1, 2):
        raise ValueError("invalid tracks")
    for i, track in enumerate(tracks):
        source = urlsplit(track["url"])
        if source.scheme != "https" or source.username or source.password:
            raise ValueError("invalid track")
        req = urllib.request.Request(source.geturl(), headers={
            "Referer": url, "User-Agent": "Mozilla/5.0",
        })
        with urllib.request.urlopen(req, timeout=15) as response, open(f"track{i}", "xb") as out:
            if int(response.headers.get("Content-Length", 0)) > remaining:
                raise ValueError("too large")
            while chunk := response.read(65536):
                remaining -= len(chunk)
                if remaining < 0:
                    raise ValueError("too large")
                out.write(chunk)

args = [ffmpeg, "-nostdin", "-loglevel", "error"]
for i in range(len(tracks)):
    args.extend(["-protocol_whitelist", "file", "-f", "mov", "-i", f"track{i}"])
os.execv(ffmpeg, args + ["-map", "0:v:0", "-map", "1:a:0" if len(tracks) == 2 else "0:a?",
                         "-c", "copy", "-map_metadata", "-1", "video.mp4"])
