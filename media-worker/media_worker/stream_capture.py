from __future__ import annotations

import re
import shutil
import subprocess
import threading
import time
from collections import deque
from typing import Callable, Optional


_LOGIN = re.compile(r"^[A-Za-z0-9_]{3,25}$")
_MAX_FRAME_BYTES = 1_048_576


class MediaCaptureError(RuntimeError):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def validate_login(login: str) -> str:
    if not isinstance(login, str) or not _LOGIN.fullmatch(login.strip()):
        raise MediaCaptureError("invalid_broadcaster_login")
    return login.strip().lower()


class TwitchStreamCapture:
    """Fixed-channel Streamlink/FFmpeg audio source; never accepts a raw URL."""

    def __init__(self, login: str, streamlink_path: str, ffmpeg_path: str):
        self.login = validate_login(login)
        self.streamlink_path = streamlink_path
        self.ffmpeg_path = ffmpeg_path
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._children: list[subprocess.Popen] = []
        self._metrics_lock = threading.Lock()
        self._source_bytes = 0
        self._byte_samples: deque[tuple[float, int]] = deque(maxlen=512)
        self._selected_rendition: Optional[str] = None

    def stop(self) -> None:
        self._stop.set()
        with self._lock:
            children = list(self._children)
        for child in children:
            if child.poll() is None:
                try:
                    child.terminate()
                except OSError:
                    pass
        for child in children:
            if child.poll() is None:
                try:
                    child.wait(timeout=2)
                except Exception:
                    try:
                        child.kill()
                        child.wait(timeout=1)
                    except Exception:
                        pass

    def _set_children(self, *children: subprocess.Popen) -> None:
        with self._lock:
            self._children = [child for child in children if child is not None]

    def _clear_children(self) -> None:
        with self._lock:
            self._children = []

    def _record_source_bytes(self, count: int) -> None:
        now = time.monotonic()
        with self._metrics_lock:
            self._source_bytes += count
            self._byte_samples.append((now, count))
            while self._byte_samples and now - self._byte_samples[0][0] > 10:
                self._byte_samples.popleft()

    def _record_streamlink_log(self, stream) -> None:
        pattern = re.compile(r"Opening stream:\s*([A-Za-z0-9._-]{1,40})")
        line = bytearray()
        dropping_oversized_line = False
        while True:
            chunk = stream.read(4096)
            if not chunk:
                break
            for value in chunk:
                if value == 10:
                    if not dropping_oversized_line:
                        match = pattern.search(line.decode("utf-8", errors="ignore"))
                        if match:
                            with self._metrics_lock:
                                self._selected_rendition = match.group(1)
                    line.clear()
                    dropping_oversized_line = False
                elif not dropping_oversized_line:
                    if len(line) < 4096:
                        line.append(value)
                    else:
                        line.clear()
                        dropping_oversized_line = True

    def snapshot(self) -> dict:
        now = time.monotonic()
        with self._metrics_lock:
            while self._byte_samples and now - self._byte_samples[0][0] > 10:
                self._byte_samples.popleft()
            total = sum(size for _, size in self._byte_samples)
            elapsed = min(10.0, max(0.5, now - self._byte_samples[0][0])) if self._byte_samples else 0.0
            return {
                "sourceBytes": self._source_bytes,
                "sourceBytesPerSecond": round(total / elapsed, 2) if elapsed else 0.0,
                "selectedRendition": self._selected_rendition,
            }

    def run(
        self,
        on_chunk: Callable[[bytes], None],
        on_status: Callable[[str, Optional[str]], None],
        on_reset: Callable[[], None],
    ) -> None:
        if not shutil.which(self.streamlink_path):
            on_status("error", "streamlink_not_found")
            return
        if not shutil.which(self.ffmpeg_path):
            on_status("error", "ffmpeg_not_found")
            return

        backoff = (1, 2, 4, 8, 15)
        attempt = 0
        first = True
        while not self._stop.is_set():
            streamlink = None
            ffmpeg = None
            pump_thread = None
            log_thread = None
            try:
                if not first:
                    on_reset()
                first = False
                on_status("connecting", None)
                url = "https://www.twitch.tv/" + self.login
                streamlink = subprocess.Popen(
                    [
                        self.streamlink_path,
                        "--no-config",
                        "--stdout",
                        "--loglevel", "info",
                        "--hls-live-edge", "2",
                        "--ringbuffer-size", "1M",
                        "--stream-timeout", "30",
                        "--stream-segment-timeout", "10",
                        "--stream-segment-threads", "1",
                        url,
                        "audio_only,worst",
                    ],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    bufsize=0,
                )
                self._set_children(streamlink)
                if self._stop.is_set():
                    break
                if streamlink.stdout is None or streamlink.stderr is None:
                    raise MediaCaptureError("streamlink_pipe_unavailable")

                ffmpeg = subprocess.Popen(
                    [
                        self.ffmpeg_path,
                        "-hide_banner",
                        "-nostdin",
                        "-loglevel", "error",
                        "-i", "pipe:0",
                        "-vn",
                        "-ac", "1",
                        "-ar", "16000",
                        "-f", "s16le",
                        "pipe:1",
                    ],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    bufsize=0,
                )
                self._set_children(streamlink, ffmpeg)
                if self._stop.is_set():
                    break
                if ffmpeg.stdout is None or ffmpeg.stdin is None:
                    raise MediaCaptureError("ffmpeg_pipe_unavailable")

                def forward_stream() -> None:
                    try:
                        while not self._stop.is_set():
                            data = streamlink.stdout.read(32_768)
                            if not data:
                                break
                            self._record_source_bytes(len(data))
                            ffmpeg.stdin.write(data)
                    except (BrokenPipeError, OSError, ValueError):
                        pass
                    finally:
                        try:
                            ffmpeg.stdin.close()
                        except OSError:
                            pass

                pump_thread = threading.Thread(target=forward_stream, daemon=True, name="streamlink-pump")
                log_thread = threading.Thread(
                    target=self._record_streamlink_log,
                    args=(streamlink.stderr,),
                    daemon=True,
                    name="streamlink-log-drain",
                )
                pump_thread.start()
                log_thread.start()
                on_status("connected", None)
                while not self._stop.is_set():
                    chunk = ffmpeg.stdout.read(3200)
                    if not chunk:
                        break
                    on_chunk(chunk)
                if self._stop.is_set():
                    break
                raise MediaCaptureError("stream_disconnected")
            except FileNotFoundError:
                on_status("error", "media_binary_not_found")
                return
            except MediaCaptureError as exc:
                if exc.code != "stream_disconnected":
                    on_status("error", exc.code)
                    return
            except Exception:
                if not self._stop.is_set():
                    on_status("reconnecting", "media_source_failed")
            finally:
                self._terminate(ffmpeg)
                self._terminate(streamlink)
                if pump_thread and pump_thread.is_alive():
                    pump_thread.join(timeout=3)
                if log_thread and log_thread.is_alive():
                    log_thread.join(timeout=3)
                self._clear_children()

            if self._stop.is_set():
                break
            delay = backoff[min(attempt, len(backoff) - 1)]
            attempt = min(attempt + 1, len(backoff) - 1)
            on_status("reconnecting", "stream_disconnected")
            self._stop.wait(delay)

    @staticmethod
    def _terminate(process: Optional[subprocess.Popen]) -> None:
        if process is None:
            return
        if process.poll() is None:
            try:
                process.terminate()
                process.wait(timeout=2)
            except Exception:
                try:
                    process.kill()
                    process.wait(timeout=1)
                except Exception:
                    pass

    @classmethod
    def capture_frame(
        cls,
        login: str,
        streamlink_path: str,
        ffmpeg_path: str,
        timeout_seconds: int = 5,
        maximum_bytes: int = _MAX_FRAME_BYTES,
        maximum_width: int = 1280,
        maximum_height: int = 720,
    ) -> bytes:
        normalized_login = validate_login(login)
        if not shutil.which(streamlink_path):
            raise MediaCaptureError("streamlink_not_found")
        if not shutil.which(ffmpeg_path):
            raise MediaCaptureError("ffmpeg_not_found")

        url = "https://www.twitch.tv/" + normalized_login
        streamlink = None
        ffmpeg = None
        try:
            streamlink = subprocess.Popen(
                [
                    streamlink_path,
                    "--no-config",
                    "--stdout",
                    "--loglevel", "error",
                    "--hls-live-edge", "2",
                    "--ringbuffer-size", "1M",
                    "--stream-timeout", str(timeout_seconds),
                    "--stream-segment-timeout", str(timeout_seconds),
                    "--stream-segment-threads", "1",
                    url,
                    "160p,360p,480p,worst",
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                bufsize=0,
            )
            if streamlink.stdout is None:
                raise MediaCaptureError("streamlink_pipe_unavailable")
            scale = f"scale='min({maximum_width},iw)':'min({maximum_height},ih)':force_original_aspect_ratio=decrease"
            ffmpeg = subprocess.Popen(
                [
                    ffmpeg_path,
                    "-hide_banner",
                    "-nostdin",
                    "-loglevel", "error",
                    "-i", "pipe:0",
                    "-frames:v", "1",
                    "-vf", scale,
                    "-q:v", "4",
                    "-fs", str(maximum_bytes + 1),
                    "-f", "image2pipe",
                    "-vcodec", "mjpeg",
                    "pipe:1",
                ],
                stdin=streamlink.stdout,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                bufsize=0,
            )
            streamlink.stdout.close()
            output, _ = ffmpeg.communicate(timeout=timeout_seconds)
            streamlink.terminate()
            try:
                streamlink.wait(timeout=1)
            except Exception:
                streamlink.kill()
                streamlink.wait(timeout=1)
            if ffmpeg.returncode != 0 or not output:
                raise MediaCaptureError("frame_unavailable")
            if len(output) > maximum_bytes:
                raise MediaCaptureError("frame_too_large")
            if not output.startswith(b"\xff\xd8") or not output.endswith(b"\xff\xd9"):
                raise MediaCaptureError("invalid_frame")
            return output
        except subprocess.TimeoutExpired as exc:
            raise MediaCaptureError("frame_timeout") from exc
        except MediaCaptureError:
            raise
        except Exception as exc:
            raise MediaCaptureError("frame_capture_failed") from exc
        finally:
            cls._terminate(ffmpeg)
            cls._terminate(streamlink)
