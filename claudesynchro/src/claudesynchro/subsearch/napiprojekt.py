"""napiprojekt.pl by file hash (subtitles made for exactly this file).

The site's title search (www.napiprojekt.pl) sits behind a Cloudflare browser check, so only the
hash API is used.
"""

from __future__ import annotations

from .hashes import napiprojekt_hash, napiprojekt_subhash
from .http import Http, HttpError
from .models import Candidate, ProviderError, Query

API_URL = "https://napiprojekt.pl/unit_napisy/dl.php"
LANGUAGES = {"pl": "PL", "en": "ENG"}


class Napiprojekt:
    name = "napiprojekt"

    def __init__(self, http: Http | None = None):
        self.http = http or Http(min_interval=1.0)

    def _query(self, md5: str, language: str) -> bytes | None:
        params = {
            "v": "dreambox",
            "kolejka": "false",
            "nick": "",
            "pass": "",
            "napios": "Linux",
            "l": LANGUAGES.get(language, "PL"),
            "f": md5,
            "t": napiprojekt_subhash(md5),
        }
        try:
            r = self.http.get(API_URL, params=params)
        except HttpError as err:
            raise ProviderError(f"napiprojekt request failed: {err}") from err
        if not r.ok:
            raise ProviderError(f"napiprojekt request failed: HTTP {r.status}")
        if r.body[:4] == b"NPc0" or not r.body.strip():
            return None
        return r.body

    def search(self, query: Query) -> list[Candidate]:
        if query.video is None or query.language not in LANGUAGES:
            return []
        try:
            md5 = napiprojekt_hash(query.video)
        except OSError as err:
            raise ProviderError(f"Cannot read the video for napiprojekt's hash: {err}") from err
        if self._query(md5, query.language) is None:
            return []
        return [
            Candidate(
                provider=self.name,
                id=md5,
                title=query.video.name,
                releases=["made for this exact file (hash)"],
                language=query.language,
                hash_match=True,
            )
        ]

    def download(self, candidate: Candidate) -> list[tuple[str, bytes]]:
        content = self._query(candidate.id, candidate.language)
        if content is None:
            raise ProviderError("napiprojekt no longer has these subtitles")
        return [(f"napiprojekt-{candidate.id}.txt", content)]

    def check(self) -> str:
        self._query("0" * 32, "pl")
        return "reachable"
