"""Provider settings from the environment (Subsyncarr++ passes the values saved in its Settings page)."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

ALL_PROVIDERS = ["napisy24", "napiprojekt", "opensubtitles"]


def _env(name: str) -> str:
    return (os.environ.get(name) or "").strip()


@dataclass
class SearchConfig:
    providers: list[str] = field(
        default_factory=lambda: [p.strip().lower() for p in (_env("SUBTITLE_PROVIDERS") or ",".join(ALL_PROVIDERS)).split(",") if p.strip()]
    )
    napisy24_username: str = field(default_factory=lambda: _env("NAPISY24_USERNAME"))
    napisy24_password: str = field(default_factory=lambda: os.environ.get("NAPISY24_PASSWORD") or "")
    opensubtitles_api_key: str = field(default_factory=lambda: _env("OPENSUBTITLES_API_KEY"))
    opensubtitles_username: str = field(default_factory=lambda: _env("OPENSUBTITLES_USERNAME"))
    opensubtitles_password: str = field(default_factory=lambda: os.environ.get("OPENSUBTITLES_PASSWORD") or "")


def make_providers(config: SearchConfig, data_dir: Path, only: list[str] | None = None) -> tuple[list, dict[str, str]]:
    """Providers that are enabled and configured, and the reasons the others are not used."""
    from .models import NotConfigured
    from .napiprojekt import Napiprojekt
    from .napisy24 import Napisy24
    from .opensubtitles import OpenSubtitles

    state_dir = data_dir / "subsearch"
    providers, skipped = [], {}
    for name in only or config.providers:
        try:
            if name == "napisy24":
                providers.append(Napisy24(config.napisy24_username, config.napisy24_password, state_dir))
            elif name == "napiprojekt":
                providers.append(Napiprojekt())
            elif name == "opensubtitles":
                providers.append(
                    OpenSubtitles(
                        config.opensubtitles_api_key,
                        config.opensubtitles_username,
                        config.opensubtitles_password,
                        state_dir,
                    )
                )
            else:
                skipped[name] = "unknown provider"
        except NotConfigured as err:
            skipped[name] = str(err)
    return providers, skipped
