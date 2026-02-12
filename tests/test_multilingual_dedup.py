from app.services.dedup import compute_simhash
from app.services.embeddings import _local_embedding


def test_simhash_handles_cyrillic_text():
    value = compute_simhash("Электромобили и батареи переходят в новую фазу роста")
    assert isinstance(value, int)
    assert value != 0


def test_local_embedding_handles_chinese_text():
    vector = _local_embedding("电动汽车电池技术取得新突破")
    assert vector.shape[0] == 384
    assert float(vector.sum()) > 0.0
