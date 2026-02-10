from datetime import datetime, timezone

from app.core.enums import ArticleStatus, Topic
from app.db.models import Article
from app.services.extraction import classify_topic
from app.services.ranking import select_top_articles


def test_classify_topic_priority_order():
    text = (
        "Autonomous vehicle platform adds vehicle software updates, "
        "BMS controls, battery thermal management, SDV stack, and EV charging."
    )
    topic = classify_topic(title=text, summary=None, full_text=None)
    assert topic == Topic.AV


def test_classify_vehicle_software_over_bms_and_battery():
    text = "Vehicle software stack ships OTA update with BMS and battery telemetry."
    topic = classify_topic(title=text, summary=None, full_text=None)
    assert topic == Topic.VEHICLE_SOFTWARE


def test_classify_bms_over_battery_and_sdv():
    text = "Battery management system (BMS) update improves SDV energy estimation."
    topic = classify_topic(title=text, summary=None, full_text=None)
    assert topic == Topic.BMS


def test_rank_order_matches_topic_weights():
    now = datetime.now(timezone.utc)
    topic_order = [
        Topic.AV,
        Topic.VEHICLE_SOFTWARE,
        Topic.BMS,
        Topic.BATTERY,
        Topic.SDV,
        Topic.EV,
        Topic.OTHER,
    ]

    articles = []
    cluster_sizes: dict[int, int] = {}
    for idx, topic in enumerate(topic_order, start=1):
        article = Article(
            id=idx,
            source_id=1,
            title=f"{topic.value} headline",
            url=f"https://example.com/{idx}",
            normalized_url=f"https://example.com/{idx}",
            canonical_domain="example.com",
            summary="summary",
            topic=topic,
            status=ArticleStatus.NEW,
            published_at=now,
            extracted_facts_json={"numbers": [{"value": "10", "unit": "kwh"}], "who": []},
        )
        articles.append(article)
        cluster_sizes[idx] = 1

    selected = select_top_articles(
        articles,
        cluster_sizes=cluster_sizes,
        now=now,
        min_items=7,
        max_items=7,
        desired_items=7,
    )

    assert [article.topic for article in selected] == topic_order


def test_rank_order_matches_entity_then_topic_priority():
    now = datetime.now(timezone.utc)
    article_specs = [
        ("Tesla breakthrough", Topic.OTHER),
        ("Hypercars launch limited EV line", Topic.OTHER),
        ("NVIDIA automotive compute update", Topic.OTHER),
        ("Openpilot rollout expands", Topic.OTHER),
        ("BYD announces platform update", Topic.OTHER),
        ("Autonomous vehicles trial expands", Topic.AV),
        ("Vehicle software stack update", Topic.VEHICLE_SOFTWARE),
        ("Battery management system calibration", Topic.BMS),
        ("Battery factory capacity increase", Topic.BATTERY),
        ("SDV feature release", Topic.SDV),
        ("EV charging network expansion", Topic.EV),
        ("General auto industry update", Topic.OTHER),
    ]

    articles = []
    cluster_sizes: dict[int, int] = {}
    for idx, (title, topic) in enumerate(article_specs, start=1):
        article = Article(
            id=idx,
            source_id=1,
            title=title,
            url=f"https://example.com/prio/{idx}",
            normalized_url=f"https://example.com/prio/{idx}",
            canonical_domain="example.com",
            summary="summary",
            topic=topic,
            status=ArticleStatus.NEW,
            published_at=now,
            extracted_facts_json={"numbers": [{"value": "10", "unit": "kwh"}], "who": []},
        )
        articles.append(article)
        cluster_sizes[idx] = 1

    selected = select_top_articles(
        articles,
        cluster_sizes=cluster_sizes,
        now=now,
        min_items=12,
        max_items=12,
        desired_items=12,
    )

    assert [article.title for article in selected] == [spec[0] for spec in article_specs]
