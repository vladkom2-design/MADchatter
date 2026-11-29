from __future__ import annotations

import threading
from typing import Any


class FasterWhisperEngine:
    def __init__(self, model_name: str, language: str, device: str, compute_type: str, cache_dir: str):
        self.model_name = model_name
        self.language = language
        self.device = device
        self.compute_type = compute_type
        self.cache_dir = cache_dir
        self._lock = threading.Lock()
        self._model: Any = None
        self._state = "idle"

    @property
    def state(self) -> str:
        with self._lock:
            return self._state

    def load(self) -> None:
        with self._lock:
            if self._model is not None:
                self._state = "ready"
                return
            self._state = "loading"
        try:
            from faster_whisper import WhisperModel
            model = WhisperModel(
                self.model_name,
                device=self.device,
                compute_type=self.compute_type,
                download_root=self.cache_dir,
            )
        except Exception:
            with self._lock:
                self._state = "error"
            raise
        with self._lock:
            self._model = model
            self._state = "ready"

    def transcribe(self, pcm: bytes | bytearray | memoryview) -> list[dict]:
        import numpy as np
        with self._lock:
            model = self._model
        if model is None:
            raise RuntimeError("whisper_model_not_loaded")
        audio = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
        if audio.size == 0:
            return []
        segments, _ = model.transcribe(
            audio,
            language=self.language,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 500},
            beam_size=5,
            without_timestamps=False,
            condition_on_previous_text=False,
        )
        result = []
        for segment in segments:
            text = (segment.text or "").strip()
            if not text:
                continue
            result.append({
                "text": text[:1200],
                "start": max(0.0, float(segment.start)),
                "end": max(float(segment.start), float(segment.end)),
            })
        return result

    def close(self) -> None:
        with self._lock:
            self._model = None
            self._state = "idle"
