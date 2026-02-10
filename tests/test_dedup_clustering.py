from datetime import datetime, timezone

from app.services.dedup import DedupCandidate, cluster_candidates
from app.services.embeddings import EmbeddingProvider



def test_cluster_candidates_groups_exact_url_variants():
    now = datetime.now(timezone.utc)
    candidates = [
        DedupCandidate(
            article_id=1,
            normalized_url="https://example.com/news/ev",
            title="Battery plant expansion announced",
            content="Battery plant expansion announced in Europe with 20 GWh capacity.",
            published_at=now,
        ),
        DedupCandidate(
            article_id=2,
            normalized_url="https://example.com/news/ev",
            title="Battery plant expansion announced",
            content="Battery plant expansion announced in Europe with twenty GWh capacity.",
            published_at=now,
        ),
    ]

    clusters, _ = cluster_candidates(candidates, embedder=EmbeddingProvider(backend="local"))

    assert len(clusters) == 1
    assert sorted(clusters[0].member_ids) == [1, 2]



def test_cluster_candidates_separates_distinct_topics():
    now = datetime.now(timezone.utc)
    candidates = [
        DedupCandidate(
            article_id=10,
            normalized_url="https://a.com/1",
            title="EV fast charging rollout in Texas",
            content="A new 350kW fast charging corridor opens in Texas.",
            published_at=now,
        ),
        DedupCandidate(
            article_id=11,
            normalized_url="https://b.com/2",
            title="Semiconductor earnings beat expectations",
            content="A semiconductor company reported quarterly earnings growth.",
            published_at=now,
        ),
    ]

    clusters, _ = cluster_candidates(candidates, embedder=EmbeddingProvider(backend="local"))

    assert len(clusters) == 2
