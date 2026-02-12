from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path
from urllib.parse import urlparse

import pandas as pd
import streamlit as st
import streamlit.components.v1 as components

# Ensure imports work even when Streamlit is launched outside repository root.
PROJECT_ROOT = Path(__file__).resolve().parents[2]
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from app.dashboard import api_client

st.set_page_config(page_title="Daily EV News Agent", page_icon="🚗", layout="wide")
st.title("Daily EV News Agent")
st.caption("Local-first dashboard with source management, charts, log observation, and runtime configuration")


def _safe_df(rows):
    return pd.DataFrame(rows) if rows else pd.DataFrame()


def _json_input(value):
    try:
        return json.loads(value) if value else {}
    except Exception as exc:
        raise ValueError(f"Invalid JSON: {exc}") from exc


def _is_local_api_url(url: str) -> bool:
    parsed = urlparse(url)
    return (parsed.hostname or "").lower() in {"localhost", "127.0.0.1"}


def _tail_file(path: Path, lines: int = 30) -> str:
    if not path.exists():
        return ""
    try:
        content = path.read_text(encoding="utf-8", errors="replace").splitlines()
        return "\n".join(content[-lines:])
    except Exception:
        return ""


def _python_candidates() -> list[str]:
    candidates: list[str] = [sys.executable]
    venv_python = PROJECT_ROOT / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if venv_python.exists():
        candidates.append(str(venv_python))
    candidates.extend(["python3", "python"])

    deduped: list[str] = []
    seen: set[str] = set()
    for item in candidates:
        if item and item not in seen:
            deduped.append(item)
            seen.add(item)
    return deduped


def _start_local_api() -> tuple[bool, str]:
    parsed = urlparse(api_client.API_BASE_URL)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or 8000

    try:
        api_client.health()
        return True, f"Local API already running on {host}:{port}"
    except Exception:
        pass

    runtime_dir = PROJECT_ROOT / ".runtime"
    runtime_dir.mkdir(parents=True, exist_ok=True)
    log_file = runtime_dir / "api.log"

    failures: list[str] = []

    for python_cmd in _python_candidates():
        cmd = [
            python_cmd,
            "-m",
            "uvicorn",
            "app.api.main:app",
            "--host",
            host,
            "--port",
            str(port),
        ]

        try:
            with log_file.open("ab") as log_handle:
                process = subprocess.Popen(
                    cmd,
                    cwd=str(PROJECT_ROOT),
                    stdout=log_handle,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                )
        except Exception as exc:
            failures.append(f"{python_cmd}: spawn failed ({exc})")
            continue

        for _ in range(20):
            try:
                api_client.health()
                return True, f"Local API started on {host}:{port}"
            except Exception:
                if process.poll() is not None:
                    break
                time.sleep(0.5)

        return_code = process.poll()
        if return_code is None:
            try:
                process.terminate()
                process.wait(timeout=1.0)
            except Exception:
                process.kill()
        failures.append(f"{python_cmd}: exited with code {return_code}")

    tail = _tail_file(log_file)
    details = " | ".join(failures) if failures else "no launch attempts succeeded"
    if tail:
        return False, f"API start failed ({details}). Last log lines:\n{tail}"
    return False, f"API start failed ({details}). Check log: {log_file}"


def _render_metrics_charts(metrics: dict):
    st.markdown("#### Throughput")
    article_df = _safe_df(metrics.get("articles_by_day", []))
    run_df = _safe_df(metrics.get("runs_by_day", []))
    topic_df = _safe_df(metrics.get("topic_distribution", []))
    status_df = _safe_df(metrics.get("status_distribution", []))
    log_level_df = _safe_df(metrics.get("log_level_distribution", []))

    col_a, col_b = st.columns(2)
    with col_a:
        if not article_df.empty:
            st.caption("Articles captured by day")
            st.line_chart(article_df.set_index("label")[["value"]], use_container_width=True)
        else:
            st.info("No article metrics available")
    with col_b:
        if not run_df.empty:
            st.caption("Pipeline runs by day")
            st.line_chart(run_df.set_index("label")[["success", "failed"]], use_container_width=True)
        else:
            st.info("No run metrics available")

    col_c, col_d, col_e = st.columns(3)
    with col_c:
        st.caption("Topic distribution")
        if not topic_df.empty:
            st.bar_chart(topic_df.set_index("label")[["value"]], use_container_width=True)
        else:
            st.info("No topic distribution data")
    with col_d:
        st.caption("Article status distribution")
        if not status_df.empty:
            st.bar_chart(status_df.set_index("label")[["value"]], use_container_width=True)
        else:
            st.info("No status distribution data")
    with col_e:
        st.caption("Log level distribution")
        if not log_level_df.empty:
            st.bar_chart(log_level_df.set_index("label")[["value"]], use_container_width=True)
        else:
            st.info("No log level distribution data")


with st.sidebar:
    st.subheader("Backend")
    st.write(f"API: `{api_client.API_BASE_URL}`")
    if st.button("Refresh", use_container_width=True, key="sidebar_refresh"):
        st.rerun()

    backend_available = False
    backend_error = None
    try:
        health = api_client.health()
        backend_available = True
        st.session_state["auto_start_api_attempted"] = False
        st.success(f"{health['status']} | {health['utc_time']}")
    except Exception as exc:
        backend_error = str(exc)
        st.error(f"Backend unavailable: {exc}")
        if _is_local_api_url(api_client.API_BASE_URL):
            attempted = bool(st.session_state.get("auto_start_api_attempted", False))
            if not attempted:
                st.session_state["auto_start_api_attempted"] = True
                with st.spinner("Starting local API..."):
                    ok, message = _start_local_api()
                if ok:
                    st.success(message)
                    st.rerun()
                st.warning(message)
            st.caption("Detected local API URL. You can start backend from here.")
            if st.button("Start Local API", use_container_width=True, key="sidebar_start_local_api"):
                ok, message = _start_local_api()
                if ok:
                    st.success(message)
                    st.rerun()
                else:
                    st.error(message)

if not backend_available:
    st.subheader("Backend Required")
    st.error(f"Dashboard API is unreachable: {backend_error}")
    st.caption("Start the API in another terminal with: `make run-api`")
    local_log = PROJECT_ROOT / ".runtime" / "api.log"
    if local_log.exists():
        with st.expander("Local API log tail"):
            st.code(_tail_file(local_log, lines=40) or "(no log output yet)")
    st.stop()


overview_tab, preview_tab, sources_tab, news_tab, observability_tab, runtime_tab, logs_tab = st.tabs(
    [
        "Overview",
        "Newsletter Preview",
        "Sources",
        "News History",
        "Observability",
        "Config & Secrets",
        "Logs & Audit",
    ]
)

with overview_tab:
    col1, col2 = st.columns([2, 1])
    with col1:
        st.subheader("Pipeline")
        force_post = st.checkbox("Force regenerate daily post for today", value=False, key="ov_force_post")
        output_language = st.selectbox(
            "Output language",
            options=["en", "tr"],
            index=0,
            help="Select 'tr' for Turkish daily post generation.",
            key="ov_output_language",
        )
        if st.button("Run Pipeline Now", type="primary", key="ov_run_now"):
            try:
                outcome = api_client.run_pipeline_async(force_post=force_post, output_language=output_language)
                st.success(f"Run queued: {outcome['run_id']} | status={outcome['status']}")
                st.info("Refresh run history below to track completion.")
                st.json(outcome)
            except Exception as exc:
                st.error(str(exc))

        try:
            run_page = api_client.list_runs_page(limit=20, offset=0)
            st.dataframe(_safe_df(run_page.get("items", [])), use_container_width=True, hide_index=True)
        except Exception as exc:
            st.error(f"Failed to fetch runs: {exc}")

    with col2:
        st.subheader("Stats")
        try:
            metrics = api_client.stats()
            st.metric("Sources", metrics.get("sources", 0))
            st.metric("Articles", metrics.get("articles", 0))
            st.metric("Runs", metrics.get("runs", 0))
            st.metric("Duplicates", metrics.get("duplicates", 0))
        except Exception as exc:
            st.error(str(exc))

    st.subheader("Latest Daily Post")
    try:
        post = api_client.latest_post()
        if post:
            st.markdown(f"### {post['headline']}")
            st.markdown(post["content_markdown"])
            with st.expander("Plain text"):
                st.text(post["content_text"])
        else:
            st.info("No daily post found yet.")
    except Exception as exc:
        st.error(str(exc))

with preview_tab:
    st.subheader("Newsletter Drafts")
    st.caption(
        "Workflow: `draft -> authorized -> posted` (X verified). "
        "Alternative states: `manual_posted` and `deleted`."
    )

    list_col1, list_col2, list_col3 = st.columns(3)
    with list_col1:
        status_filter = st.selectbox(
            "Status filter",
            options=["", "draft", "authorized", "posted", "manual_posted", "deleted"],
            key="newsletter_status_filter",
        )
    with list_col2:
        docs_page_size = st.selectbox("Page size", [10, 20, 50], index=1, key="newsletter_page_size")
    with list_col3:
        docs_page_number = st.number_input("Page", min_value=1, value=1, step=1, key="newsletter_page_number")

    docs_offset = int((docs_page_number - 1) * docs_page_size)
    try:
        docs_page = api_client.list_newsletter_documents_page(
            status=status_filter or None,
            limit=int(docs_page_size),
            offset=docs_offset,
        )
        doc_rows = docs_page.get("items", [])
        st.caption(
            f"Documents shown: {len(doc_rows)} "
            f"(offset={docs_page.get('offset', 0)}, total={docs_page.get('total', len(doc_rows))})"
        )
        st.dataframe(_safe_df(doc_rows), use_container_width=True, hide_index=True)
    except Exception as exc:
        st.error(f"Could not fetch newsletter documents: {exc}")
        doc_rows = []

    if doc_rows:
        selected_doc_id = st.selectbox(
            "Newsletter Document ID",
            [row["id"] for row in doc_rows],
            key="newsletter_selected_doc",
        )
        try:
            doc = api_client.get_newsletter_document(selected_doc_id)
        except Exception as exc:
            st.error(str(exc))
            doc = None

        if doc:
            st.markdown(f"### Document `{doc['id']}`")
            st.write(
                f"Status: `{doc['status']}` | Post date: `{doc['post_date']}` | "
                f"Daily post id: `{doc['daily_post_id']}`"
            )

            collections = (doc.get("newsletter") or {}).get("news_collections", [])
            if not collections:
                st.warning("No news collections available for this document.")
            else:
                selected_collection = st.selectbox(
                    "Collection",
                    [c.get("collection_id") for c in collections],
                    key="newsletter_collection",
                )
                collection = next((c for c in collections if c.get("collection_id") == selected_collection), collections[0])
                variants = collection.get("language_variants") or []
                variant_languages = sorted({(v.get("language") or "en") for v in variants})
                selected_language = st.selectbox(
                    "Language Variant",
                    options=variant_languages or ["en"],
                    key="newsletter_language",
                )
                variant = next(
                    (v for v in variants if (v.get("language") or "").lower() == selected_language.lower()),
                    {
                        "language": selected_language,
                        "headline": "",
                        "content_markdown": "",
                        "content_text": "",
                        "tone": "neutral",
                        "context_level": "standard",
                    },
                )

                st.markdown("#### News Collection")
                st.dataframe(_safe_df(collection.get("news", [])), use_container_width=True, hide_index=True)

                st.markdown("#### Editor")
                edit_tone = st.selectbox(
                    "Tone",
                    options=["neutral", "analytical", "executive", "technical"],
                    index=0
                    if (variant.get("tone") or "neutral") not in ["neutral", "analytical", "executive", "technical"]
                    else ["neutral", "analytical", "executive", "technical"].index(variant.get("tone") or "neutral"),
                    key="newsletter_tone",
                )
                edit_context = st.selectbox(
                    "Context Level",
                    options=["brief", "standard", "deep"],
                    index=0
                    if (variant.get("context_level") or "standard") not in ["brief", "standard", "deep"]
                    else ["brief", "standard", "deep"].index(variant.get("context_level") or "standard"),
                    key="newsletter_context",
                )
                edit_headline = st.text_input(
                    "Headline",
                    value=variant.get("headline") or "",
                    key="newsletter_edit_headline",
                )
                edit_markdown = st.text_area(
                    "Markdown Content",
                    value=variant.get("content_markdown") or "",
                    height=260,
                    key="newsletter_edit_markdown",
                )
                edit_text = st.text_area(
                    "Plain Text Content",
                    value=variant.get("content_text") or "",
                    height=180,
                    key="newsletter_edit_text",
                )
                action_note = st.text_input("Action note (optional)", key="newsletter_action_note")

                action_col1, action_col2, action_col3 = st.columns(3)
                with action_col1:
                    if st.button("Save Draft", use_container_width=True, key="newsletter_save_draft"):
                        try:
                            api_client.save_newsletter_draft(
                                selected_doc_id,
                                {
                                    "collection_id": selected_collection,
                                    "language": selected_language,
                                    "headline": edit_headline,
                                    "content_markdown": edit_markdown,
                                    "content_text": edit_text,
                                    "tone": edit_tone,
                                    "context_level": edit_context,
                                    "note": action_note or None,
                                },
                            )
                            st.success("Draft saved.")
                            st.rerun()
                        except Exception as exc:
                            st.error(str(exc))
                with action_col2:
                    if st.button("Authorize", use_container_width=True, key="newsletter_authorize"):
                        try:
                            api_client.authorize_newsletter_document(selected_doc_id, note=action_note or None)
                            st.success("Status updated to authorized.")
                            st.rerun()
                        except Exception as exc:
                            st.error(str(exc))
                with action_col3:
                    if st.button("Post Manually", use_container_width=True, key="newsletter_manual_posted"):
                        try:
                            api_client.mark_newsletter_manual_posted(selected_doc_id, note=action_note or None)
                            st.success("Status updated to manual_posted.")
                            st.rerun()
                        except Exception as exc:
                            st.error(str(exc))

                action_col4, action_col5 = st.columns(2)
                with action_col4:
                    if st.button("Post to X", use_container_width=True, type="primary", key="newsletter_post_to_x"):
                        try:
                            api_client.post_newsletter_to_x(
                                selected_doc_id,
                                {
                                    "collection_id": selected_collection,
                                    "language": selected_language,
                                    "note": action_note or None,
                                },
                            )
                            st.success("Posted to X and status updated to posted.")
                            st.rerun()
                        except Exception as exc:
                            st.error(str(exc))
                with action_col5:
                    if st.button("Delete Document", use_container_width=True, key="newsletter_delete_doc"):
                        try:
                            api_client.delete_newsletter_document(selected_doc_id, note=action_note or None)
                            st.warning("Document marked as deleted.")
                            st.rerun()
                        except Exception as exc:
                            st.error(str(exc))

                st.markdown("#### Chatbot Fine-Tune / Convert")
                refine_col1, refine_col2, refine_col3 = st.columns(3)
                with refine_col1:
                    refine_source_lang = st.selectbox(
                        "Source language",
                        options=["en", "tr"],
                        index=0 if selected_language == "en" else 1,
                        key="newsletter_refine_source_lang",
                    )
                with refine_col2:
                    refine_target_lang = st.selectbox(
                        "Target language",
                        options=["en", "tr"],
                        index=1 if selected_language == "en" else 0,
                        key="newsletter_refine_target_lang",
                    )
                with refine_col3:
                    refine_tone = st.selectbox(
                        "Target tone",
                        options=["neutral", "analytical", "executive", "technical"],
                        index=1,
                        key="newsletter_refine_tone",
                    )
                refine_context = st.selectbox(
                    "Target context level",
                    options=["brief", "standard", "deep"],
                    index=1,
                    key="newsletter_refine_context",
                )
                refine_instruction = st.text_area(
                    "Refine instruction",
                    value="Improve clarity, keep factual links, and adapt style for newsletter readers.",
                    height=90,
                    key="newsletter_refine_instruction",
                )
                if st.button("Run Chatbot Fine-Tune", use_container_width=True, key="newsletter_refine_btn"):
                    try:
                        api_client.refine_newsletter_document(
                            selected_doc_id,
                            {
                                "collection_id": selected_collection,
                                "source_language": refine_source_lang,
                                "target_language": refine_target_lang,
                                "tone": refine_tone,
                                "context_level": refine_context,
                                "user_instruction": refine_instruction,
                            },
                        )
                        st.success("Chatbot refinement completed. Saved as draft.")
                        st.rerun()
                    except Exception as exc:
                        st.error(str(exc))

                st.markdown("#### Version History")
                try:
                    versions_page = api_client.list_newsletter_versions(
                        selected_doc_id,
                        collection_id=selected_collection,
                        language=selected_language,
                        limit=50,
                        offset=0,
                    )
                    version_rows = versions_page.get("items", [])
                    if version_rows:
                        version_df = _safe_df(version_rows)
                        display_cols = [
                            "version_id",
                            "at",
                            "action",
                            "actor",
                            "tone",
                            "context_level",
                            "note",
                        ]
                        st.dataframe(version_df[display_cols], use_container_width=True, hide_index=True)

                        selected_version_id = st.selectbox(
                            "Rollback target version",
                            options=[row.get("version_id", "") for row in version_rows],
                            key="newsletter_version_select",
                        )
                        if st.button(
                            "Rollback to Selected Version",
                            use_container_width=True,
                            key="newsletter_rollback_version",
                        ):
                            try:
                                api_client.rollback_newsletter_document(
                                    selected_doc_id,
                                    selected_version_id,
                                    note=action_note or None,
                                )
                                st.success("Rollback applied. Document set to draft.")
                                st.rerun()
                            except Exception as exc:
                                st.error(str(exc))
                    else:
                        st.info("No versions found for this collection/language yet.")
                except Exception as exc:
                    st.error(f"Could not fetch version history: {exc}")

                st.markdown("#### Preview")
                st.markdown(edit_markdown or "_No markdown content_")

with sources_tab:
    st.subheader("Configured Sources")
    try:
        source_rows = api_client.list_sources()
    except Exception as exc:
        st.error(str(exc))
        source_rows = []

    source_df = _safe_df(source_rows)
    st.dataframe(source_df, use_container_width=True, hide_index=True)

    st.markdown("#### Source Health")
    try:
        health_rows = api_client.list_source_health(window=100)
        health_df = _safe_df(health_rows)
        if not health_df.empty and "success_rate" in health_df.columns:
            health_df["success_rate_pct"] = health_df["success_rate"].apply(
                lambda x: f"{x * 100:.1f}%" if pd.notna(x) else "n/a"
            )
        st.dataframe(health_df, use_container_width=True, hide_index=True)
        if not health_df.empty and {"source_name", "success_rate"}.issubset(health_df.columns):
            chart_df = health_df[["source_name", "success_rate"]].copy()
            chart_df["success_rate"] = chart_df["success_rate"].fillna(0.0)
            st.caption("Source success rate")
            st.bar_chart(chart_df.set_index("source_name")[["success_rate"]], use_container_width=True)
    except Exception as exc:
        st.warning(f"Source health unavailable: {exc}")

    st.markdown("#### Add Source")
    with st.form("add_source"):
        source_type = st.selectbox("Type", ["rss", "scrape", "x", "grok"], key="src_add_type")
        name = st.text_input("Name", key="src_add_name")
        enabled = st.checkbox("Enabled", value=True, key="src_add_enabled")
        polling_minutes = st.number_input("Polling Frequency (minutes)", min_value=5, value=1440, key="src_add_poll")
        tags = st.text_input("Tags (comma-separated)", value="EV", key="src_add_tags")
        config_raw = st.text_area(
            "Config JSON",
            value='{"url": "https://electrek.co/feed/"}' if source_type == "rss" else "{}",
            height=160,
            key="src_add_cfg",
        )
        auth_raw = st.text_area("Auth JSON (optional)", value="{}", height=80, key="src_add_auth")
        submit_add = st.form_submit_button("Create Source")

    if submit_add:
        try:
            payload = {
                "source_type": source_type,
                "name": name,
                "enabled": enabled,
                "polling_minutes": int(polling_minutes),
                "tags_json": [item.strip() for item in tags.split(",") if item.strip()],
                "config_json": _json_input(config_raw),
                "auth_json": _json_input(auth_raw) if auth_raw.strip() else None,
            }
            created = api_client.create_source(payload)
            st.success(f"Created source id={created['id']}")
            st.rerun()
        except Exception as exc:
            st.error(str(exc))

    st.markdown("#### Edit / Toggle / Delete")
    source_ids = [row["id"] for row in source_rows]
    if source_ids:
        selected_id = st.selectbox("Source ID", source_ids, key="src_edit_id")
        source = next(row for row in source_rows if row["id"] == selected_id)

        col_a, col_b, col_c = st.columns(3)
        with col_a:
            if st.button("Enable", use_container_width=True, key="src_enable"):
                try:
                    api_client.toggle_source(selected_id, True)
                    st.rerun()
                except Exception as exc:
                    st.error(str(exc))
        with col_b:
            if st.button("Disable", use_container_width=True, key="src_disable"):
                try:
                    api_client.toggle_source(selected_id, False)
                    st.rerun()
                except Exception as exc:
                    st.error(str(exc))
        with col_c:
            if st.button("Delete", use_container_width=True, type="secondary", key="src_delete"):
                try:
                    api_client.delete_source(selected_id)
                    st.rerun()
                except Exception as exc:
                    st.error(str(exc))

        with st.form("edit_source"):
            edit_name = st.text_input("Name", value=source["name"], key="src_edit_name")
            source_types = ["rss", "scrape", "x", "grok"]
            edit_type = st.selectbox(
                "Type",
                source_types,
                index=source_types.index(source["source_type"]),
                key="src_edit_type",
            )
            edit_enabled = st.checkbox("Enabled", value=source["enabled"], key="src_edit_enabled")
            edit_polling = st.number_input(
                "Polling minutes",
                min_value=5,
                value=int(source["polling_minutes"]),
                key="src_edit_poll",
            )
            edit_tags = st.text_input("Tags", value=", ".join(source.get("tags_json") or []), key="src_edit_tags")
            edit_config = st.text_area(
                "Config JSON",
                value=json.dumps(source.get("config_json", {}), indent=2),
                height=160,
                key="src_edit_cfg",
            )
            edit_auth = st.text_area(
                "Auth JSON",
                value=json.dumps(source.get("auth_json", {}) if source.get("auth_json") else {}, indent=2),
                height=80,
                key="src_edit_auth",
            )
            submit_edit = st.form_submit_button("Save Changes")

        if submit_edit:
            try:
                payload = {
                    "source_type": edit_type,
                    "name": edit_name,
                    "enabled": edit_enabled,
                    "polling_minutes": int(edit_polling),
                    "tags_json": [item.strip() for item in edit_tags.split(",") if item.strip()],
                    "config_json": _json_input(edit_config),
                    "auth_json": _json_input(edit_auth) if edit_auth.strip() else None,
                }
                api_client.update_source(selected_id, payload)
                st.success("Source updated")
                st.rerun()
            except Exception as exc:
                st.error(str(exc))

with news_tab:
    st.subheader("News Item History")

    col1, col2, col3, col4, col5 = st.columns(5)
    with col1:
        f_topic = st.selectbox(
            "Topic",
            ["", "AV", "Vehicle Software", "BMS", "Battery", "SDV", "EV", "Other"],
            key="news_topic",
        )
    with col2:
        f_status = st.selectbox("Status", ["", "new", "duplicate", "ignored", "selected"], key="news_status")
    with col3:
        f_source = st.text_input("Source ID", key="news_source_id")
    with col4:
        f_search = st.text_input("Search", key="news_search")
    with col5:
        page_size = st.selectbox("Page size", [50, 100, 200], index=1, key="news_page_size")

    page_number = st.number_input("Page", min_value=1, value=1, step=1, key="news_page_number")

    params = {"limit": int(page_size), "offset": int((page_number - 1) * page_size)}
    if f_topic:
        params["topic"] = f_topic
    if f_status:
        params["status"] = f_status
    if f_source.strip().isdigit():
        params["source_id"] = int(f_source.strip())
    if f_search.strip():
        params["search"] = f_search.strip()

    try:
        article_page = api_client.list_articles_page(params=params)
        article_rows = article_page.get("items", [])
        total_articles = article_page.get("total", len(article_rows))
        st.caption(
            f"Showing {len(article_rows)} items (offset={article_page.get('offset', 0)}, total={total_articles})"
        )
    except Exception as exc:
        st.error(str(exc))
        article_rows = []

    table_cols = [
        "id",
        "source_id",
        "title",
        "url",
        "published_at",
        "topic",
        "status",
        "cluster_id",
        "relevance_score",
    ]
    article_df = _safe_df(article_rows)
    if not article_df.empty:
        st.dataframe(article_df[table_cols], use_container_width=True, hide_index=True)
    else:
        st.info("No items for current filters")

    article_ids = [row["id"] for row in article_rows]
    if article_ids:
        selected_article_id = st.selectbox("Inspect Article ID", article_ids, key="news_inspect_id")
        article = next(row for row in article_rows if row["id"] == selected_article_id)

        st.markdown(f"### {article['title']}")
        st.write(article["url"])
        st.write(f"Topic: `{article['topic']}` | Status: `{article['status']}`")

        with st.expander("Extracted facts", expanded=True):
            st.json(article.get("extracted_facts_json") or {})

        col_a, col_b = st.columns(2)
        with col_a:
            if st.button("Mark Ignored", use_container_width=True, key="news_ignore"):
                try:
                    api_client.update_article_status(selected_article_id, "ignored")
                    st.success("Article marked as ignored")
                    st.rerun()
                except Exception as exc:
                    st.error(str(exc))
        with col_b:
            if article.get("cluster_id") and st.button("View Cluster", use_container_width=True, key="news_cluster"):
                try:
                    cluster = api_client.get_cluster(article["cluster_id"])
                    st.info(f"Cluster {cluster['cluster_id']} primary={cluster['primary_article_id']}")
                    st.write("Members:", cluster["article_ids"])
                except Exception as exc:
                    st.error(str(exc))

with observability_tab:
    st.subheader("System Observability")
    days = st.selectbox("Metrics window (days)", [1, 3, 7, 14, 30], index=3, key="obs_days")
    if st.button("Refresh Metrics", key="obs_refresh_metrics"):
        st.rerun()

    try:
        metrics_payload = api_client.system_metrics(days=int(days))
        _render_metrics_charts(metrics_payload)
    except Exception as exc:
        st.error(f"Could not fetch metrics: {exc}")

    st.markdown("#### Error Recovery")
    try:
        recovery_payload = api_client.system_recovery(days=int(days))
        rec_col1, rec_col2, rec_col3 = st.columns(3)
        with rec_col1:
            st.metric("Recovered Steps", recovery_payload.get("recovered_steps", 0))
        with rec_col2:
            st.metric("Failed Steps", recovery_payload.get("failed_steps", 0))
        with rec_col3:
            st.metric("Retry Attempts", recovery_payload.get("total_retry_attempts", 0))

        by_step_df = _safe_df(recovery_payload.get("by_step", []))
        if not by_step_df.empty:
            st.dataframe(by_step_df, use_container_width=True, hide_index=True)
            chart_df = by_step_df[["step", "recovered_count", "failed_count"]].copy()
            st.caption("Recovery outcomes by pipeline step")
            st.bar_chart(chart_df.set_index("step")[["recovered_count", "failed_count"]], use_container_width=True)
        else:
            st.info("No recovery events in selected window.")
    except Exception as exc:
        st.error(f"Could not fetch recovery metrics: {exc}")

    st.markdown("#### Recent System Logs")
    log_col1, log_col2, log_col3, log_col4 = st.columns(4)
    with log_col1:
        recent_level = st.selectbox(
            "Level",
            ["all", "info", "warning", "error"],
            key="obs_recent_log_level",
        )
    with log_col2:
        recent_limit = st.selectbox("Row count", [50, 100, 200, 500], index=1, key="obs_recent_log_limit")
    with log_col3:
        live_tail_enabled = st.checkbox("Live tail", value=False, key="obs_recent_log_live_tail")
    with log_col4:
        live_tail_interval = st.selectbox("Interval (sec)", [2, 3, 5, 10, 15, 30], index=2, key="obs_recent_log_interval")

    if st.button("Refresh Recent Logs", key="obs_refresh_logs"):
        st.rerun()

    try:
        recent_logs = api_client.system_recent_logs(
            level=None if recent_level == "all" else recent_level,
            limit=int(recent_limit),
        )
        recent_df = _safe_df(recent_logs)
        st.dataframe(recent_df, use_container_width=True, hide_index=True)

        if live_tail_enabled:
            st.caption(f"Live tail active: refreshing every {live_tail_interval}s")
            components.html(
                f"""
                <script>
                    setTimeout(function() {{
                        window.parent.location.reload();
                    }}, {int(live_tail_interval) * 1000});
                </script>
                """,
                height=0,
            )
    except Exception as exc:
        st.error(f"Could not fetch recent logs: {exc}")

with runtime_tab:
    st.subheader("Runtime Config Parameters")
    st.info("Changes are written to `.env`. Restart API/dashboard to ensure all long-lived modules pick up updates.")

    try:
        config_rows = api_client.list_system_config()
        config_df = _safe_df(config_rows)
        st.dataframe(config_df, use_container_width=True, hide_index=True)
    except Exception as exc:
        st.error(f"Could not fetch config parameters: {exc}")
        config_rows = []

    if config_rows:
        st.markdown("#### Update Parameter")
        config_key = st.selectbox(
            "Config key",
            [row["key"] for row in config_rows],
            key="cfg_update_key",
        )
        selected_cfg = next(row for row in config_rows if row["key"] == config_key)

        choices = selected_cfg.get("choices")
        if choices:
            try:
                default_index = choices.index(selected_cfg["value"])
            except ValueError:
                default_index = 0
            cfg_value = st.selectbox(
                "Value",
                choices,
                index=default_index,
                key="cfg_update_choice",
            )
        else:
            cfg_value = st.text_input(
                "Value",
                value=str(selected_cfg["value"]),
                key="cfg_update_text",
            )

        if st.button("Save Config Parameter", key="cfg_update_btn"):
            try:
                updated = api_client.update_system_config(config_key, str(cfg_value))
                st.success(f"Updated {updated['key']} = {updated['value']}")
            except Exception as exc:
                st.error(str(exc))

    st.markdown("---")
    st.subheader("Secrets")
    st.caption("Secret values are masked when listed.")

    try:
        secret_rows = api_client.list_system_secrets()
        secret_df = _safe_df(secret_rows)
        st.dataframe(secret_df, use_container_width=True, hide_index=True)
    except Exception as exc:
        st.error(f"Could not fetch secrets: {exc}")
        secret_rows = []

    if secret_rows:
        secret_key = st.selectbox(
            "Secret key",
            [row["key"] for row in secret_rows],
            key="secret_key_select",
        )
        secret_value = st.text_input("Secret value", type="password", key="secret_value_input")

        col_secret_a, col_secret_b = st.columns(2)
        with col_secret_a:
            if st.button("Set Secret", use_container_width=True, key="secret_set_btn"):
                if not secret_value.strip():
                    st.error("Secret value cannot be empty")
                else:
                    try:
                        api_client.set_system_secret(secret_key, secret_value.strip())
                        st.success(f"Updated secret {secret_key}")
                        st.rerun()
                    except Exception as exc:
                        st.error(str(exc))
        with col_secret_b:
            if st.button("Clear Secret", use_container_width=True, key="secret_clear_btn"):
                try:
                    api_client.clear_system_secret(secret_key)
                    st.success(f"Cleared secret {secret_key}")
                    st.rerun()
                except Exception as exc:
                    st.error(str(exc))

with logs_tab:
    st.subheader("Run Logs & Audit")

    runs_col1, runs_col2 = st.columns(2)
    with runs_col1:
        runs_page_size = st.selectbox("Runs page size", [20, 50, 100], index=1, key="run_page_size")
    with runs_col2:
        runs_page_num = st.number_input("Runs page", min_value=1, value=1, step=1, key="run_page_num")

    runs_offset = int((runs_page_num - 1) * runs_page_size)

    try:
        runs_page = api_client.list_runs_page(limit=int(runs_page_size), offset=runs_offset)
        runs = runs_page.get("items", [])
        st.caption(
            f"Runs shown: {len(runs)} (offset={runs_page.get('offset', 0)}, total={runs_page.get('total', len(runs))})"
        )
    except Exception as exc:
        st.error(str(exc))
        runs = []

    run_df = _safe_df(runs)
    st.dataframe(run_df, use_container_width=True, hide_index=True)

    run_ids = [row["id"] for row in runs]
    if run_ids:
        selected_run = st.selectbox("Run ID", run_ids, key="log_selected_run")

        if st.button("Recover Selected Run", key="log_recover_run_btn", use_container_width=True):
            try:
                recovered = api_client.recover_pipeline_run(selected_run)
                st.success(f"Recovery run started/completed: {recovered['run_id']} status={recovered['status']}")
                st.rerun()
            except Exception as exc:
                st.error(str(exc))

        log_col1, log_col2, log_col3 = st.columns(3)
        with log_col1:
            level_filter = st.selectbox("Level", ["all", "info", "warning", "error"], key="log_level_filter")
        with log_col2:
            logs_page_size = st.selectbox("Logs page size", [100, 200, 500], index=1, key="log_page_size")
        with log_col3:
            logs_page_num = st.number_input("Logs page", min_value=1, value=1, step=1, key="log_page_num")

        logs_offset = int((logs_page_num - 1) * logs_page_size)

        try:
            logs_page = api_client.list_run_logs_page(
                selected_run,
                limit=int(logs_page_size),
                offset=logs_offset,
                level=None if level_filter == "all" else level_filter,
            )
            logs = logs_page.get("items", [])
            logs_df = _safe_df(logs)
            st.caption(
                f"Logs shown: {len(logs)} (offset={logs_page.get('offset', 0)}, total={logs_page.get('total', len(logs))})"
            )
            st.dataframe(logs_df, use_container_width=True, hide_index=True)
            if not logs_df.empty:
                csv = logs_df.to_csv(index=False).encode("utf-8")
                st.download_button(
                    label="Download Logs as CSV",
                    data=csv,
                    file_name=f"pipeline_logs_{selected_run}_{datetime.utcnow().date()}.csv",
                    mime="text/csv",
                    key="log_download_csv",
                )
        except Exception as exc:
            st.error(str(exc))
