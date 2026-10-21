"""OpenSubtitles.com REST API (needs an API key; a free account raises the daily download limit).

https://opensubtitles.stoplight.io/docs/opensubtitles-api
"""

from __future__ import annotations

import json
import time
from pathlib import Path

from .hashes import opensubtitles_hash
from .http import Http, HttpError
from .models import AuthError, Candidate, NotConfigured, ProviderError, Query

API_URL = "https://api.opensubtitles.com/api/v1"
APP_USER_AGENT = "Subsyncarrplusplus v0.1"
TOKEN_MAX_AGE = 23 * 3600


def _imdb_number(imdb_id: str | None) -> str | None:
    if not imdb_id:
        return None
    digits = imdb_id.lower().removeprefix("tt").lstrip("0")
    return digits or None


def parse_results(payload: dict, query: Query) -> list[Candidate]:
    out = []
    for item in payload.get("data") or []:
        attrs = item.get("attributes") or {}
        files = attrs.get("files") or []
        if not files or attrs.get("language", query.language) != query.language:
            continue
        feature = attrs.get("feature_details") or {}
        if query.is_episode and feature.get("season_number") not in (None, query.season):
            continue
        if query.is_episode and feature.get("episode_number") not in (None, query.episode):
            continue
        flags = []
        if attrs.get("machine_translated") or attrs.get("ai_translated"):
            flags.append("machine-translated")
        if attrs.get("hearing_impaired"):
            flags.append("hearing-impaired")
        if attrs.get("foreign_parts_only"):
            flags.append("foreign-parts-only")
        imdb = feature.get("imdb_id")
        out.append(
            Candidate(
                provider="opensubtitles",
                id=str(files[0].get("file_id")),
                title=str(feature.get("title") or feature.get("movie_name") or ""),
                releases=[r for r in [attrs.get("release")] if r],
                language=attrs.get("language") or query.language,
                fps=float(attrs["fps"]) if attrs.get("fps") else None,
                downloads=attrs.get("download_count"),
                author=(attrs.get("uploader") or {}).get("name"),
                year=feature.get("year"),
                season=feature.get("season_number"),
                episode=feature.get("episode_number"),
                imdb_id=f"tt{int(imdb):07d}" if isinstance(imdb, int) else None,
                hash_match=bool(attrs.get("moviehash_match")),
                flags=flags,
                data={"file_id": files[0].get("file_id"), "file_name": files[0].get("file_name")},
            )
        )
    return out


class OpenSubtitles:
    name = "opensubtitles"

    def __init__(self, api_key: str, username: str, password: str, data_dir: Path, http: Http | None = None):
        if not api_key:
            raise NotConfigured("OpenSubtitles.com needs an API key")
        self.api_key = api_key
        self.username = username
        self.password = password
        self.token_file = data_dir / "opensubtitles-token.json"
        self.http = http or Http(min_interval=1.0, user_agent=APP_USER_AGENT)

    def _headers(self, token: str | None = None) -> dict[str, str]:
        headers = {"Api-Key": self.api_key, "Accept": "application/json"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        return headers

    def _call(self, method: str, path: str, base: str = API_URL, token: str | None = None, **kw):
        try:
            r = self.http.request(method, f"{base}{path}", headers=self._headers(token), **kw)
        except HttpError as err:
            raise ProviderError(f"OpenSubtitles request failed: {err}") from err
        try:
            payload = r.json()
        except ValueError:
            payload = {}
        if r.status == 401:
            raise AuthError(f"OpenSubtitles rejected the API key or login: {payload.get('message', r.status)}")
        if not r.ok:
            raise ProviderError(f"OpenSubtitles: {payload.get('message') or payload.get('errors') or f'HTTP {r.status}'}")
        return payload

    def _token(self) -> tuple[str | None, str]:
        """(token, api base) for the account, cached on disk for a day."""
        if not (self.username and self.password):
            return None, API_URL
        try:
            cached = json.loads(self.token_file.read_text(encoding="utf-8"))
            if cached.get("user") == self.username and time.time() - cached.get("at", 0) < TOKEN_MAX_AGE:
                return cached["token"], cached["base"]
        except (OSError, ValueError, KeyError):
            pass
        payload = self._call("POST", "/login", json_body={"username": self.username, "password": self.password})
        base = f"https://{payload['base_url']}/api/v1" if payload.get("base_url") else API_URL
        token = payload.get("token")
        try:
            self.token_file.parent.mkdir(parents=True, exist_ok=True)
            self.token_file.write_text(
                json.dumps({"user": self.username, "token": token, "base": base, "at": time.time()}), encoding="utf-8"
            )
        except OSError:
            pass
        return token, base

    def search(self, query: Query) -> list[Candidate]:
        params: dict[str, str | int] = {"languages": query.language}
        imdb = _imdb_number(query.imdb_id)
        if query.is_episode:
            params.update({"season_number": query.season or 0, "episode_number": query.episode or 0, "type": "episode"})
            if imdb:
                params["parent_imdb_id"] = imdb
        else:
            params["type"] = "movie"
            if imdb:
                params["imdb_id"] = imdb
            if query.year:
                params["year"] = query.year
        if not imdb:
            if not query.title:
                return []
            params["query"] = query.title.lower()
        if query.video is not None:
            try:
                moviehash = opensubtitles_hash(query.video)
            except OSError:
                moviehash = None
            if moviehash:
                params["moviehash"] = moviehash
        # The API redirects unless the parameters are sorted and lower-case.
        payload = self._call("GET", "/subtitles", params=dict(sorted(params.items())))
        return parse_results(payload, query)

    def download(self, candidate: Candidate) -> list[tuple[str, bytes]]:
        token, base = self._token()
        payload = self._call(
            "POST", "/download", base=base, token=token, json_body={"file_id": int(candidate.data.get("file_id") or candidate.id)}
        )
        link = payload.get("link")
        if not link:
            raise ProviderError(f"OpenSubtitles: {payload.get('message') or 'no download link (daily limit?)'}")
        try:
            r = self.http.get(link)
        except HttpError as err:
            raise ProviderError(f"OpenSubtitles download failed: {err}") from err
        if not r.ok:
            raise ProviderError(f"OpenSubtitles download failed: HTTP {r.status}")
        return [(payload.get("file_name") or candidate.data.get("file_name") or f"{candidate.id}.srt", r.body)]

    def check(self) -> str:
        if self.username and self.password:
            token, base = self._token()
            info = self._call("GET", "/infos/user", base=base, token=token).get("data") or {}
            return (
                f"logged in as {self.username}, {info.get('remaining_downloads', '?')} of "
                f"{info.get('allowed_downloads', '?')} downloads left today"
            )
        self._call("GET", "/infos/formats")
        return "API key works (no account: downloads are limited)"
