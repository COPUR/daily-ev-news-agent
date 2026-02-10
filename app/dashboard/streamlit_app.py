from __future__ import annotations

import json
from datetime import datetime

import pandas as pd
import streamlit as st

from app.dashboard import api_client

st.set_page_config(page_title="Daily EV News Agent", page_icon="🚗", layout="wide")
st.title("Daily EV News Agent")
st.caption("Local-first dashboard for sources, pipeline runs, dedup clusters, and daily post output")



def _safe_df(rows):
    return pd.DataFrame(rows) if rows else pd.DataFrame()



def _json_input(value):
    try:
        return json.loads(value) if value else {}
    except Exception as exc:
        raise ValueError(f"Invalid JSON: {exc}") from exc


with st.sidebar:
    st.subheader("Backend")
    st.write(f"API: `{api_client.API_BASE_URL}`")
    if st.button("Refresh", use_container_width=True):
        st.rerun()

    try:
        health = api_client.health()
        st.success(f"{health['status']} | {health['utc_time']}")
    except Exception as exc:
        st.error(f"Backend unavailable: {exc}")


overview_tab, sources_tab, news_tab, logs_tab = st.tabs([
    "Overview",
    "Sources",
    "News History",
    "Logs & Audit",
])

with overview_tab:
    col1, col2 = st.columns([2, 1])
    with col1:
        st.subheader("Pipeline")
        force_post = st.checkbox("Force regenerate daily post for today", value=False)
        output_language = st.selectbox(
            "Output language",
            options=["en", "tr"],
            index=0,
            help="Select 'tr' for Turkish daily post generation.",
        )
        if st.button("Run Pipeline Now", type="primary"):
            try:
                outcome = api_client.run_pipeline(force_post=force_post, output_language=output_language)
                st.success(f"Run completed: {outcome['run_id']} | status={outcome['status']}")
                st.json(outcome)
            except Exception as exc:
                st.error(str(exc))

        try:
            run_rows = api_client.list_runs(limit=20)
            st.dataframe(_safe_df(run_rows), use_container_width=True, hide_index=True)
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

with sources_tab:
    st.subheader("Configured Sources")
    try:
        source_rows = api_client.list_sources()
    except Exception as exc:
        st.error(str(exc))
        source_rows = []

    source_df = _safe_df(source_rows)
    st.dataframe(source_df, use_container_width=True, hide_index=True)

    st.markdown("#### Add Source")
    with st.form("add_source"):
        source_type = st.selectbox("Type", ["rss", "scrape", "x"])
        name = st.text_input("Name")
        enabled = st.checkbox("Enabled", value=True)
        polling_minutes = st.number_input("Polling Frequency (minutes)", min_value=5, value=1440)
        tags = st.text_input("Tags (comma-separated)", value="EV")
        config_raw = st.text_area(
            "Config JSON",
            value='{"url": "https://electrek.co/feed/"}' if source_type == "rss" else "{}",
            height=160,
        )
        auth_raw = st.text_area("Auth JSON (optional)", value="{}", height=80)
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
        selected_id = st.selectbox("Source ID", source_ids)
        source = next(row for row in source_rows if row["id"] == selected_id)

        col_a, col_b, col_c = st.columns(3)
        with col_a:
            if st.button("Enable", use_container_width=True):
                try:
                    api_client.toggle_source(selected_id, True)
                    st.rerun()
                except Exception as exc:
                    st.error(str(exc))
        with col_b:
            if st.button("Disable", use_container_width=True):
                try:
                    api_client.toggle_source(selected_id, False)
                    st.rerun()
                except Exception as exc:
                    st.error(str(exc))
        with col_c:
            if st.button("Delete", use_container_width=True, type="secondary"):
                try:
                    api_client.delete_source(selected_id)
                    st.rerun()
                except Exception as exc:
                    st.error(str(exc))

        with st.form("edit_source"):
            edit_name = st.text_input("Name", value=source["name"])
            edit_type = st.selectbox("Type", ["rss", "scrape", "x"], index=["rss", "scrape", "x"].index(source["source_type"]))
            edit_enabled = st.checkbox("Enabled", value=source["enabled"])
            edit_polling = st.number_input("Polling minutes", min_value=5, value=int(source["polling_minutes"]))
            edit_tags = st.text_input("Tags", value=", ".join(source.get("tags_json") or []))
            edit_config = st.text_area("Config JSON", value=json.dumps(source.get("config_json", {}), indent=2), height=160)
            edit_auth = st.text_area("Auth JSON", value=json.dumps(source.get("auth_json", {}) if source.get("auth_json") else {}, indent=2), height=80)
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

    col1, col2, col3, col4 = st.columns(4)
    with col1:
        f_topic = st.selectbox("Topic", ["", "EV", "SDV", "Battery", "Other"])
    with col2:
        f_status = st.selectbox("Status", ["", "new", "duplicate", "ignored", "selected"])
    with col3:
        f_source = st.text_input("Source ID")
    with col4:
        f_search = st.text_input("Search")

    params = {"limit": 500}
    if f_topic:
        params["topic"] = f_topic
    if f_status:
        params["status"] = f_status
    if f_source.strip().isdigit():
        params["source_id"] = int(f_source.strip())
    if f_search.strip():
        params["search"] = f_search.strip()

    try:
        article_rows = api_client.list_articles(params=params)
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
        selected_article_id = st.selectbox("Inspect Article ID", article_ids)
        article = next(row for row in article_rows if row["id"] == selected_article_id)

        st.markdown(f"### {article['title']}")
        st.write(article["url"])
        st.write(f"Topic: `{article['topic']}` | Status: `{article['status']}`")

        with st.expander("Extracted facts", expanded=True):
            st.json(article.get("extracted_facts_json") or {})

        col_a, col_b = st.columns(2)
        with col_a:
            if st.button("Mark Ignored", use_container_width=True):
                try:
                    api_client.update_article_status(selected_article_id, "ignored")
                    st.success("Article marked as ignored")
                    st.rerun()
                except Exception as exc:
                    st.error(str(exc))
        with col_b:
            if article.get("cluster_id") and st.button("View Cluster", use_container_width=True):
                try:
                    cluster = api_client.get_cluster(article["cluster_id"])
                    st.info(f"Cluster {cluster['cluster_id']} primary={cluster['primary_article_id']}")
                    st.write("Members:", cluster["article_ids"])
                except Exception as exc:
                    st.error(str(exc))

with logs_tab:
    st.subheader("Run Logs & Audit")

    try:
        runs = api_client.list_runs(limit=100)
    except Exception as exc:
        st.error(str(exc))
        runs = []

    run_df = _safe_df(runs)
    st.dataframe(run_df, use_container_width=True, hide_index=True)

    run_ids = [row["id"] for row in runs]
    if run_ids:
        selected_run = st.selectbox("Run ID", run_ids)
        try:
            logs = api_client.list_run_logs(selected_run)
            logs_df = _safe_df(logs)

            level_filter = st.selectbox("Level", ["all", "info", "warning", "error"])
            if level_filter != "all" and not logs_df.empty:
                logs_df = logs_df[logs_df["level"] == level_filter]

            st.dataframe(logs_df, use_container_width=True, hide_index=True)
            if st.button("Download Logs as CSV") and not logs_df.empty:
                csv = logs_df.to_csv(index=False).encode("utf-8")
                st.download_button(
                    label="Save CSV",
                    data=csv,
                    file_name=f"pipeline_logs_{selected_run}_{datetime.utcnow().date()}.csv",
                    mime="text/csv",
                )
        except Exception as exc:
            st.error(str(exc))
