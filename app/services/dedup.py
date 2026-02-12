from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field
from datetime import datetime
from difflib import SequenceMatcher

import numpy as np

from app.services.embeddings import EmbeddingProvider, cosine_similarity

TOKEN_PATTERN = re.compile(r"[^\W_]{2,}", re.UNICODE)
CJK_PATTERN = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")


@dataclass
class DedupThresholds:
    title_similarity: float = 0.88
    simhash_distance: int = 8
    embedding_similarity: float = 0.82


@dataclass
class DedupCandidate:
    article_id: int
    normalized_url: str
    title: str
    content: str
    published_at: datetime | None


@dataclass
class CandidateFeatures:
    candidate: DedupCandidate
    title_norm: str
    simhash_value: int
    embedding: np.ndarray
    content_fingerprint: str


@dataclass
class ClusterResult:
    primary_article_id: int
    member_ids: list[int] = field(default_factory=list)
    reasons: dict[int, list[str]] = field(default_factory=dict)



def _tokens(text: str) -> list[str]:
    payload = (text or "").lower()
    tokens = TOKEN_PATTERN.findall(payload)
    if tokens:
        return tokens

    cjk_chars = [char for char in payload if CJK_PATTERN.match(char)]
    if len(cjk_chars) >= 2:
        return ["".join(cjk_chars[idx : idx + 2]) for idx in range(len(cjk_chars) - 1)]
    return cjk_chars



def compute_simhash(text: str, bits: int = 64) -> int:
    tokens = _tokens(text)
    if not tokens:
        return 0

    vector = [0] * bits
    for token in tokens:
        token_hash = int(hashlib.md5(token.encode("utf-8")).hexdigest(), 16)
        for i in range(bits):
            bit = 1 if token_hash & (1 << i) else -1
            vector[i] += bit

    result = 0
    for i, value in enumerate(vector):
        if value >= 0:
            result |= 1 << i
    return result



def hamming_distance(value_a: int, value_b: int) -> int:
    return (value_a ^ value_b).bit_count()



def title_similarity(title_a: str, title_b: str) -> float:
    return SequenceMatcher(None, (title_a or "").lower(), (title_b or "").lower()).ratio()



def build_features(candidate: DedupCandidate, embedder: EmbeddingProvider) -> CandidateFeatures:
    content = candidate.content or candidate.title
    emb = embedder.encode(content)
    fingerprint = hashlib.sha256(content.encode("utf-8", errors="ignore")).hexdigest()
    return CandidateFeatures(
        candidate=candidate,
        title_norm=(candidate.title or "").strip().lower(),
        simhash_value=compute_simhash(content),
        embedding=emb,
        content_fingerprint=fingerprint,
    )



def choose_primary(current: CandidateFeatures, challenger: CandidateFeatures) -> CandidateFeatures:
    def quality(features: CandidateFeatures) -> tuple[int, float]:
        content_len = len(features.candidate.content or "")
        published_score = features.candidate.published_at.timestamp() if features.candidate.published_at else float("inf")
        return (content_len, -published_score)

    return challenger if quality(challenger) > quality(current) else current



def should_link(primary: CandidateFeatures, other: CandidateFeatures, thresholds: DedupThresholds) -> tuple[bool, list[str]]:
    reasons: list[str] = []

    if primary.candidate.normalized_url and primary.candidate.normalized_url == other.candidate.normalized_url:
        reasons.append("exact_url")
        return True, reasons

    title_sim = title_similarity(primary.candidate.title, other.candidate.title)
    simhash_dist = hamming_distance(primary.simhash_value, other.simhash_value)
    emb_sim = cosine_similarity(primary.embedding, other.embedding)

    if title_sim >= thresholds.title_similarity:
        reasons.append(f"title:{title_sim:.3f}")
    if simhash_dist <= thresholds.simhash_distance:
        reasons.append(f"simhash:{simhash_dist}")
    if emb_sim >= thresholds.embedding_similarity:
        reasons.append(f"embedding:{emb_sim:.3f}")

    strong_pair = title_sim >= thresholds.title_similarity and simhash_dist <= thresholds.simhash_distance + 2
    strong_semantic = emb_sim >= thresholds.embedding_similarity

    return (strong_pair or strong_semantic), reasons



def cluster_candidates(
    candidates: list[DedupCandidate],
    *,
    embedder: EmbeddingProvider,
    thresholds: DedupThresholds | None = None,
) -> tuple[list[ClusterResult], dict[int, CandidateFeatures]]:
    thresholds = thresholds or DedupThresholds()
    feature_map = {item.article_id: build_features(item, embedder) for item in candidates}
    ordered = sorted(feature_map.values(), key=lambda x: x.candidate.published_at or datetime.max)

    clusters: list[tuple[CandidateFeatures, ClusterResult]] = []

    for feature in ordered:
        matched_cluster = None
        matched_reasons: list[str] = []

        for primary_feature, cluster in clusters:
            linked, reasons = should_link(primary_feature, feature, thresholds)
            if linked:
                matched_cluster = (primary_feature, cluster)
                matched_reasons = reasons
                break

        if matched_cluster is None:
            clusters.append(
                (
                    feature,
                    ClusterResult(primary_article_id=feature.candidate.article_id, member_ids=[feature.candidate.article_id]),
                )
            )
            continue

        primary_feature, cluster = matched_cluster
        cluster.member_ids.append(feature.candidate.article_id)
        cluster.reasons[feature.candidate.article_id] = matched_reasons

        maybe_primary = choose_primary(primary_feature, feature)
        if maybe_primary.candidate.article_id != primary_feature.candidate.article_id:
            cluster.primary_article_id = maybe_primary.candidate.article_id
            cluster.reasons.setdefault(primary_feature.candidate.article_id, ["demoted_primary"])
            # Swap the tuple entry in-place.
            for i, (stored_primary, stored_cluster) in enumerate(clusters):
                if stored_cluster is cluster:
                    clusters[i] = (maybe_primary, stored_cluster)
                    break

    return [cluster for _, cluster in clusters], feature_map
