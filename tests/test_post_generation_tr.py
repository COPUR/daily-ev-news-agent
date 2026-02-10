from app.db.models import Article
from app.services.post_generation import generate_daily_post



def test_generate_daily_post_turkish_fallback():
    article = Article(
        source_id=1,
        title="Togg batarya yatirimi acikladi",
        url="https://example.com/haber",
        normalized_url="https://example.com/haber",
        canonical_domain="example.com",
        summary="Yeni batarya hatti yillik kapasite artisi saglayacak.",
    )

    post = generate_daily_post([article], language="tr")

    assert post.headline.startswith("Gunluk EV Ozeti")
    assert "Neden onemli" in post.markdown
