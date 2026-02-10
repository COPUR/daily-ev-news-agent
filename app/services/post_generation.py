from __future__ import annotations

import json
from dataclasses import dataclass
from functools import lru_cache
from typing import Any

import requests

from app.core.config import get_settings
from app.db.models import Article

settings = get_settings()

SYSTEM_PROMPT_EN = (
    "You write one concise daily EV briefing. "
    "Use only provided facts. If uncertain, say 'reported'. "
    "Do not copy long source text."
)

SYSTEM_PROMPT_TR = (
    "Kisa bir gunluk EV bulteni yaziyorsun. "
    "Sadece verilen kanitlari kullan. Emin degilsen 'rapor edildi' de. "
    "Kaynak metinden uzun kopya yapma."
)

USER_PROMPT_TEMPLATE_EN = """
Generate one daily post focused on EV news with emphasis on AV, vehicle software, BMS, batteries, and SDV.

Use ONLY this structured evidence:
{evidence_json}

Requirements:
1) One headline.
2) 4-8 bullet insights.
3) One short section: Why it matters for AV/Vehicle Software/BMS/Battery/SDV/EV.
4) Source links by bullet.
5) No hallucinations. If details are uncertain, label them as reported.

Output JSON with keys:
- headline
- markdown
- text
""".strip()

USER_PROMPT_TEMPLATE_TR = """
AV, arac yazilimi, BMS, batarya ve SDV odakli, tek bir gunluk EV ozet yazisi uret.

Sadece asagidaki yapilandirilmis kaniti kullan:
{evidence_json}

Kosullar:
1) Tek bir baslik.
2) 4-8 madde icgoru.
3) Kisa bir bolum: AV/Arac Yazilimi/BMS/Batarya/SDV/EV icin neden onemli.
4) Her maddede kaynak baglantisi.
5) Halusinasyon yok. Emin degilsen 'rapor edildi' ifadesini kullan.

Asagidaki anahtarlarla JSON dondur:
- headline
- markdown
- text
""".strip()


@dataclass
class GeneratedPost:
    headline: str
    markdown: str
    text: str
    provider: str
    prompt_snapshot: str



def _language_pack(language: str) -> dict[str, str]:
    lang = (language or "en").lower()
    if lang == "tr":
        return {
            "language": "tr",
            "system_prompt": SYSTEM_PROMPT_TR,
            "user_template": USER_PROMPT_TEMPLATE_TR,
        }
    return {
        "language": "en",
        "system_prompt": SYSTEM_PROMPT_EN,
        "user_template": USER_PROMPT_TEMPLATE_EN,
    }



def _article_evidence(article: Article) -> dict[str, Any]:
    facts = article.extracted_facts_json or {}
    return {
        "article_id": article.id,
        "title": article.title,
        "topic": article.topic.value if hasattr(article.topic, "value") else str(article.topic),
        "published_at": article.published_at.isoformat() if article.published_at else None,
        "summary": article.summary,
        "key_facts": facts,
        "url": article.url,
        "domain": article.canonical_domain,
    }



def _safe_parse_json(payload: str) -> dict[str, Any] | None:
    try:
        return json.loads(payload)
    except Exception:
        start = payload.find("{")
        end = payload.rfind("}")
        if start >= 0 and end > start:
            try:
                return json.loads(payload[start : end + 1])
            except Exception:
                return None
        return None



def _fallback_post(articles: list[Article], *, language: str) -> GeneratedPost:
    is_tr = language == "tr"
    headline = (
        "Gunluk EV Ozeti: SDV ve Batarya Gelismeleri"
        if is_tr
        else "Daily EV Briefing: SDV and Battery Signals"
    )

    bullets = []
    plain_lines = [headline, ""]
    for article in articles:
        facts = article.extracted_facts_json or {}
        who = ", ".join(facts.get("who", [])[:3])
        what = facts.get("what") or article.summary or article.title
        bullet = f"- {article.title}: {what[:180]} ({article.url})"
        if who:
            bullet = f"- {article.title}: {who} | {what[:140]} ({article.url})"
        bullets.append(bullet)
        plain_lines.append(f"* {article.title} - {article.url}")

    why = (
        "Neden onemli: Bu gelismeler EV urun yetenekleri, batarya maliyet yapisi ve yazilim tanimli arac dagitim hizinda kisa vadeli degisimlere isaret ediyor."
        if is_tr
        else "Why it matters: These updates indicate near-term shifts in EV product capability, battery economics, and software-defined vehicle rollout cadence."
    )

    markdown = "\n".join(
        [
            f"# {headline}",
            "",
            "## One Cikan Icgoruler" if is_tr else "## Key Insights",
            *bullets,
            "",
            f"## {why}",
        ]
    )

    text = "\n".join(plain_lines + ["", why])

    return GeneratedPost(
        headline=headline,
        markdown=markdown,
        text=text,
        provider="rules",
        prompt_snapshot="fallback",
    )



def _generate_with_openai(prompt: str, *, system_prompt: str) -> dict[str, Any] | None:
    from openai import OpenAI

    client = OpenAI(api_key=settings.openai_api_key)
    response = client.chat.completions.create(
        model=settings.openai_model,
        temperature=0.2,
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": prompt},
        ],
    )
    content = response.choices[0].message.content or ""
    return _safe_parse_json(content)



def _generate_with_ollama(prompt: str, *, system_prompt: str) -> dict[str, Any] | None:
    response = requests.post(
        f"{settings.ollama_base_url.rstrip('/')}/api/generate",
        json={
            "model": settings.ollama_model,
            "prompt": f"{system_prompt}\n\n{prompt}",
            "stream": False,
            "format": "json",
        },
        timeout=60,
    )
    response.raise_for_status()
    payload = response.json()
    text = payload.get("response", "")
    return _safe_parse_json(text)


@lru_cache(maxsize=2)
def _get_hf_generator(model_id: str):
    from transformers import AutoModelForCausalLM, AutoTokenizer, pipeline

    tokenizer = AutoTokenizer.from_pretrained(model_id)
    model = AutoModelForCausalLM.from_pretrained(model_id)
    return pipeline(
        "text-generation",
        model=model,
        tokenizer=tokenizer,
    )



def _generate_with_huggingface(prompt: str, *, system_prompt: str) -> dict[str, Any] | None:
    generator = _get_hf_generator(settings.huggingface_model_id)
    result = generator(
        f"{system_prompt}\n\n{prompt}",
        max_new_tokens=settings.huggingface_max_new_tokens,
        do_sample=True,
        temperature=settings.huggingface_temperature,
        return_full_text=False,
    )

    if not result:
        return None

    output_text = str(result[0].get("generated_text", ""))
    return _safe_parse_json(output_text)



def generate_daily_post(articles: list[Article], *, language: str | None = None) -> GeneratedPost:
    selected_language = (language or settings.daily_post_language).lower()
    pack = _language_pack(selected_language)

    if not articles:
        return _fallback_post([], language=pack["language"])

    evidence = [_article_evidence(article) for article in articles]
    evidence_json = json.dumps(evidence, ensure_ascii=False, indent=2)
    prompt = pack["user_template"].format(evidence_json=evidence_json)

    provider = settings.llm_provider
    parsed: dict[str, Any] | None = None

    try:
        if provider == "openai" and settings.openai_api_key:
            parsed = _generate_with_openai(prompt, system_prompt=pack["system_prompt"])
        elif provider == "ollama":
            parsed = _generate_with_ollama(prompt, system_prompt=pack["system_prompt"])
        elif provider == "huggingface":
            parsed = _generate_with_huggingface(prompt, system_prompt=pack["system_prompt"])
    except Exception:
        parsed = None

    if parsed and parsed.get("headline") and parsed.get("markdown") and parsed.get("text"):
        return GeneratedPost(
            headline=str(parsed["headline"]),
            markdown=str(parsed["markdown"]),
            text=str(parsed["text"]),
            provider=provider,
            prompt_snapshot=prompt[:5000],
        )

    return _fallback_post(articles, language=pack["language"])
