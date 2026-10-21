"""What is searched for, what a provider found, and provider errors."""

from __future__ import annotations

import dataclasses
from dataclasses import dataclass, field
from pathlib import Path


class ProviderError(RuntimeError):
    """A provider could not search or download (site down, changed, quota)."""


class AuthError(ProviderError):
    """Login missing or rejected."""


class NotConfigured(ProviderError):
    """The provider needs settings that are not set (e.g. an API key); it is left out quietly."""


@dataclass
class Query:
    title: str | None = None
    year: int | None = None
    season: int | None = None
    episode: int | None = None
    imdb_id: str | None = None  # "tt1234567"
    language: str = "pl"
    video: Path | None = None
    video_size: int | None = None
    video_fps: float | None = None

    @property
    def is_episode(self) -> bool:
        return self.season is not None and self.episode is not None

    def describe(self) -> str:
        parts = [self.title or "?"]
        if self.is_episode:
            parts.append(f"S{self.season:02d}E{self.episode:02d}")
        elif self.year:
            parts.append(f"({self.year})")
        return " ".join(parts)


@dataclass
class Candidate:
    provider: str
    id: str
    title: str = ""
    releases: list[str] = field(default_factory=list)
    language: str = "pl"
    fps: float | None = None
    video_size: int | None = None  # bytes of the video the subtitles were made for
    duration: str | None = None
    downloads: int | None = None
    author: str | None = None
    year: int | None = None
    season: int | None = None
    episode: int | None = None
    imdb_id: str | None = None
    hash_match: bool = False
    flags: list[str] = field(default_factory=list)  # e.g. "machine-translated", "hearing-impaired"
    data: dict = field(default_factory=dict)  # provider-specific download details
    rank: float = 0.0
    hints: list[str] = field(default_factory=list)

    @property
    def key(self) -> str:
        return f"{self.provider}:{self.id}"

    def label(self) -> str:
        release = self.releases[0] if self.releases else self.title
        return f"{self.provider} {release}".strip()

    def to_dict(self) -> dict:
        d = dataclasses.asdict(self)
        d["key"] = self.key
        return d

    @classmethod
    def from_dict(cls, d: dict) -> "Candidate":
        names = {f.name for f in dataclasses.fields(cls)}
        return cls(**{k: v for k, v in d.items() if k in names})
