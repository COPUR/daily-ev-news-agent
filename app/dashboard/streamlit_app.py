from __future__ import annotations

import json
from datetime import datetime

import pandas as pd
import streamlit as st
import streamlit.components.v1 as components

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

    try:
        health = api_client.health()
        st.success(f"{health['status']} | {health['utc_time']}")
    except Exception as exc:
        st.error(f"Backend unavailable: {exc}")


overview_tab, sources_tab, news_tab, observability_tab, runtime_tab, logs_tab = st.tabs(
    [
        "Overview",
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
                outcome = api_client.run_pipeline(force_post=force_post, output_language=output_language)
                st.success(f"Run completed: {outcome['run_id']} | status={outcome['status']}")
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
