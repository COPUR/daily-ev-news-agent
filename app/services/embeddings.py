from __future__ import annotations

import math
import re
from dataclasses import dataclass

import numpy as np

TOKEN_PATTERN = re.compile(r"[^\W_]{2,}", re.UNICODE)
CJK_PATTERN = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")


def _local_embedding(text: str, dim: int = 384) -> np.ndarray:
    vector = np.zeros(dim, dtype=np.float32)
    payload = (text or "").lower()
    tokens = TOKEN_PATTERN.findall(payload)
    if not tokens:
        cjk_chars = [char for char in payload if CJK_PATTERN.match(char)]
        if len(cjk_chars) >= 2:
            tokens = ["".join(cjk_chars[idx : idx + 2]) for idx in range(len(cjk_chars) - 1)]
        else:
            tokens = cjk_chars

    for token in tokens:
        idx = hash(token) % dim
        vector[idx] += 1.0
    norm = float(np.linalg.norm(vector))
    if norm > 0:
        vector /= norm
    return vector


@dataclass
class EmbeddingProvider:
    backend: str = "sentence-transformers"
    model_name: str = "sentence-transformers/all-MiniLM-L6-v2"
    local_files_only: bool = True

    def __post_init__(self) -> None:
        self._model = None
        self._fallback_reason = None
        if self.backend == "sentence-transformers":
            try:
                from sentence_transformers import SentenceTransformer

                self._model = SentenceTransformer(
                    self.model_name,
                    local_files_only=self.local_files_only,
                )
            except Exception as exc:  # pragma: no cover - depends on runtime downloads
                self._model = None
                self._fallback_reason = str(exc)

    def encode(self, text: str) -> np.ndarray:
        payload = (text or "").strip()
        if not payload:
            return np.zeros(384, dtype=np.float32)

        if self._model is not None:
            emb = self._model.encode(payload, normalize_embeddings=True)
            return np.array(emb, dtype=np.float32)
        return _local_embedding(payload)



def cosine_similarity(vec_a: np.ndarray, vec_b: np.ndarray) -> float:
    denom = float(np.linalg.norm(vec_a) * np.linalg.norm(vec_b))
    if denom <= 0:
        return 0.0
    return float(np.dot(vec_a, vec_b) / denom)



def serialize_embedding(vec: np.ndarray) -> bytes:
    return vec.astype(np.float32).tobytes()



def deserialize_embedding(blob: bytes | None, dim: int = 384) -> np.ndarray:
    if not blob:
        return np.zeros(dim, dtype=np.float32)
    arr = np.frombuffer(blob, dtype=np.float32)
    if arr.shape[0] != dim:
        result = np.zeros(dim, dtype=np.float32)
        size = min(dim, arr.shape[0])
        result[:size] = arr[:size]
        return result
    return arr
