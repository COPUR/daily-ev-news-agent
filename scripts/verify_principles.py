from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

REQUIRED_FILES = (
    "README.md",
    "BACKLOG.md",
    "ROADMAP.md",
    "docs/PRINCIPLES.md",
    "docs/RUNBOOK.md",
    "docs/CI_CD.md",
    ".env.example",
    "Dockerfile.api",
    "Dockerfile.dashboard",
    ".github/workflows/ci.yml",
    ".github/workflows/release-images.yml",
)

REQUIRED_README_SECTIONS = (
    "## Compliance defaults",
    "## Local run (without Docker)",
    "## Local run (Docker)",
    "## CI/CD",
)

REQUIRED_ENV_KEYS = (
    "USER_AGENT",
    "REQUEST_TIMEOUT_SECONDS",
    "REQUEST_RATE_LIMIT_SECONDS",
    "CONNECTOR_MAX_RETRIES",
    "PIPELINE_STEP_MAX_RETRIES",
    "DAILY_POST_HOUR_UTC",
    "DAILY_POST_MINUTE_UTC",
)

SECRET_PATTERNS = (
    re.compile(r"OPENAI_API_KEY\s*=\s*sk-[A-Za-z0-9]{20,}"),
    re.compile(r"XAI_API_KEY\s*=\s*xai-[A-Za-z0-9]{20,}"),
    re.compile(r"TWITTER_BEARER_TOKEN\s*=\s*[A-Za-z0-9_%\-]{40,}"),
    re.compile(r"ghp_[A-Za-z0-9]{36}"),
    re.compile(r"-----BEGIN (?:RSA|EC|OPENSSH|PRIVATE) KEY-----"),
)

TEXT_EXTENSIONS = {
    ".md",
    ".py",
    ".yml",
    ".yaml",
    ".toml",
    ".ini",
    ".txt",
    ".env",
    ".example",
}

IGNORE_PATH_PARTS = {
    ".git",
    ".venv",
    ".pytest_cache",
    "__pycache__",
}


def _read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def _check_required_files(errors: list[str]) -> None:
    for relative in REQUIRED_FILES:
        if not (ROOT / relative).exists():
            errors.append(f"Missing required file: {relative}")


def _check_readme_sections(errors: list[str]) -> None:
    readme = ROOT / "README.md"
    if not readme.exists():
        errors.append("README.md is missing")
        return

    content = _read(readme)
    for section in REQUIRED_README_SECTIONS:
        if section not in content:
            errors.append(f"README missing section: {section}")


def _check_env_example(errors: list[str]) -> None:
    env_example = ROOT / ".env.example"
    if not env_example.exists():
        errors.append(".env.example is missing")
        return

    content = _read(env_example)
    for key in REQUIRED_ENV_KEYS:
        pattern = re.compile(rf"^{re.escape(key)}=", flags=re.MULTILINE)
        if not pattern.search(content):
            errors.append(f".env.example missing key: {key}")


def _check_dockerfiles(errors: list[str]) -> None:
    for dockerfile in ("Dockerfile.api", "Dockerfile.dashboard"):
        path = ROOT / dockerfile
        if not path.exists():
            errors.append(f"{dockerfile} is missing")
            continue

        content = _read(path)
        if "USER appuser" not in content:
            errors.append(f"{dockerfile} should run as non-root user (USER appuser missing)")
        if "PYTHONDONTWRITEBYTECODE=1" not in content:
            errors.append(f"{dockerfile} missing PYTHONDONTWRITEBYTECODE hardening")


def _check_workflow_standards(errors: list[str]) -> None:
    ci_file = ROOT / ".github/workflows/ci.yml"
    if ci_file.exists():
        content = _read(ci_file)
        if "python scripts/verify_principles.py" not in content:
            errors.append("CI workflow must run principles verification script")
        if "compose-smoke" not in content:
            errors.append("CI workflow should include compose smoke test job")
    else:
        errors.append("CI workflow file missing")

    release_file = ROOT / ".github/workflows/release-images.yml"
    if release_file.exists():
        content = _read(release_file)
        if "workflow_dispatch" not in content:
            errors.append("Release workflow should support manual dispatch")
        if "platforms: linux/amd64,linux/arm64" not in content:
            errors.append("Release workflow should build multi-arch images")
    else:
        errors.append("Release workflow file missing")


def _iter_text_files():
    for path in ROOT.rglob("*"):
        if not path.is_file():
            continue
        if any(part in IGNORE_PATH_PARTS for part in path.parts):
            continue
        if path.suffix.lower() in TEXT_EXTENSIONS or path.name == ".env.example":
            yield path


def _check_no_hardcoded_secrets(errors: list[str]) -> None:
    for path in _iter_text_files():
        try:
            content = _read(path)
        except Exception:
            continue

        for pattern in SECRET_PATTERNS:
            if pattern.search(content):
                rel = path.relative_to(ROOT).as_posix()
                errors.append(f"Possible hardcoded secret detected in {rel}: pattern {pattern.pattern}")


def run_checks() -> list[str]:
    errors: list[str] = []
    _check_required_files(errors)
    _check_readme_sections(errors)
    _check_env_example(errors)
    _check_dockerfiles(errors)
    _check_workflow_standards(errors)
    _check_no_hardcoded_secrets(errors)
    return errors


def main() -> int:
    errors = run_checks()
    if errors:
        print("Principles verification failed:")
        for err in errors:
            print(f"- {err}")
        return 1

    print("Principles verification passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
