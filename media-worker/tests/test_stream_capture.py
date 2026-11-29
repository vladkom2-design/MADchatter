import subprocess

import pytest

from media_worker.stream_capture import MediaCaptureError, TwitchStreamCapture, validate_login


class FakePipe:
    def __init__(self, chunks=None):
        self.chunks = list(chunks or [])
        self.closed = False
        self.writes = []

    def read(self, size):
        if self.chunks:
            return self.chunks.pop(0)
        return b""

    def readline(self):
        if self.chunks:
            return self.chunks.pop(0)
        return b""

    def write(self, data):
        self.writes.append(bytes(data))
        return len(data)

    def close(self):
        self.closed = True


class FakeProcess:
    def __init__(self, args, stdin=None, stdout=None, stderr=None, bufsize=0, frame=None, timeout=False):
        self.args = args
        self.stdin = stdin
        self.returncode = None
        self.terminated = False
        self.killed = False
        self.frame = frame
        self.timeout = timeout
        self.stdout = stdout
        self.stderr = stderr
        if args[0] == "streamlink":
            self.stdout = FakePipe([b"mock-stream-bytes", b""])
            if stderr == subprocess.PIPE:
                self.stderr = FakePipe([b"[streamlink][cli][info] Opening stream: 160k (hls)\n", b""])
        elif args[0] == "ffmpeg":
            if stdin == subprocess.PIPE:
                self.stdin = FakePipe()
            if frame is not None:
                self.stdout = FakePipe()
            else:
                self.stdout = FakePipe([bytes((0,)) * 3200, b""])

    def poll(self):
        return self.returncode

    def terminate(self):
        self.terminated = True
        self.returncode = 0

    def wait(self, timeout=None):
        if self.returncode is None:
            self.returncode = 0
        return self.returncode

    def kill(self):
        self.killed = True
        self.returncode = -9

    def communicate(self, timeout=None):
        if self.timeout:
            raise subprocess.TimeoutExpired(self.args, timeout)
        self.returncode = 0
        return self.frame, None


def test_login_is_normalized_and_rejects_raw_urls():
    assert validate_login("MyChannel_1") == "mychannel_1"
    with pytest.raises(MediaCaptureError, match="invalid_broadcaster_login"):
        validate_login("https://twitch.tv/channel")


def test_continuous_audio_prefers_audio_only_then_lowest_rendition_and_16khz_mono(monkeypatch):
    calls = []
    processes = []

    def fake_popen(args, **kwargs):
        calls.append((args, kwargs))
        process = FakeProcess(args, **kwargs)
        processes.append(process)
        return process

    monkeypatch.setattr("media_worker.stream_capture.shutil.which", lambda _: "/usr/bin/mock")
    monkeypatch.setattr("media_worker.stream_capture.subprocess.Popen", fake_popen)

    capture = TwitchStreamCapture("mychannel", "streamlink", "ffmpeg")

    def on_chunk(_chunk):
        import time
        deadline = time.monotonic() + 1
        while capture.snapshot()["sourceBytes"] == 0 and time.monotonic() < deadline:
            time.sleep(0.001)
        capture.stop()

    capture.run(on_chunk, lambda *_: None, lambda: None)

    assert len(calls) == 2
    streamlink_args = calls[0][0]
    ffmpeg_args = calls[1][0]
    assert streamlink_args[-1] == "audio_only,worst"
    assert streamlink_args[streamlink_args.index("--ringbuffer-size") + 1] == "1M"
    assert streamlink_args[streamlink_args.index("--stream-timeout") + 1] == "30"
    assert streamlink_args[streamlink_args.index("--stream-segment-threads") + 1] == "1"
    assert "https://www.twitch.tv/mychannel" in streamlink_args
    assert "-vn" in ffmpeg_args
    assert ffmpeg_args[ffmpeg_args.index("-ac") + 1] == "1"
    assert ffmpeg_args[ffmpeg_args.index("-ar") + 1] == "16000"
    assert ffmpeg_args[ffmpeg_args.index("-f") + 1] == "s16le"
    assert all(process.terminated or process.returncode == 0 for process in processes)
    metrics = capture.snapshot()
    assert metrics["sourceBytes"] == len(b"mock-stream-bytes")
    assert metrics["sourceBytesPerSecond"] > 0
    assert metrics["selectedRendition"] == "160k"


def test_on_demand_frame_extracts_exactly_one_bounded_jpeg(monkeypatch):
    calls = []
    frame = b"\xff\xd8\xff\xd9"
    processes = []

    def fake_popen(args, **kwargs):
        calls.append((args, kwargs))
        process = FakeProcess(args, frame=frame if args[0] == "ffmpeg" else None, **kwargs)
        processes.append(process)
        return process

    monkeypatch.setattr("media_worker.stream_capture.shutil.which", lambda _: "/usr/bin/mock")
    monkeypatch.setattr("media_worker.stream_capture.subprocess.Popen", fake_popen)

    result = TwitchStreamCapture.capture_frame("mychannel", "streamlink", "ffmpeg", 5, 1024, 1280, 720)

    assert result == frame
    streamlink_args = calls[0][0]
    ffmpeg_args = calls[1][0]
    assert streamlink_args[-1] == "160p,360p,480p,worst"
    assert streamlink_args[streamlink_args.index("--ringbuffer-size") + 1] == "1M"
    assert streamlink_args[streamlink_args.index("--stream-timeout") + 1] == "5"
    assert "-frames:v" in ffmpeg_args
    assert ffmpeg_args[ffmpeg_args.index("-frames:v") + 1] == "1"
    assert ffmpeg_args[ffmpeg_args.index("-fs") + 1] == "1025"
    assert "scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease" in ffmpeg_args
    assert calls[1][1]["stdout"] == subprocess.PIPE
    assert all(process.returncode == 0 for process in processes)


def test_frame_timeout_is_classified_and_children_are_terminated(monkeypatch):
    calls = []
    processes = []

    def fake_popen(args, **kwargs):
        calls.append((args, kwargs))
        process = FakeProcess(
            args, frame=b"", timeout=args[0] == "ffmpeg", **kwargs,
        )
        processes.append(process)
        return process

    monkeypatch.setattr("media_worker.stream_capture.shutil.which", lambda _: "/usr/bin/mock")
    monkeypatch.setattr("media_worker.stream_capture.subprocess.Popen", fake_popen)

    with pytest.raises(MediaCaptureError) as error:
        TwitchStreamCapture.capture_frame("mychannel", "streamlink", "ffmpeg", 1, 1024, 1280, 720)

    assert error.value.code == "frame_timeout"
    assert all(process.terminated or process.killed for process in processes)
