"""napisy24.pl: search by title (series: title + season + episode), download with a free account.

Bazarr's napisy24 provider only asks by file hash, so it finds nothing unless somebody uploaded
subtitles for exactly that file. The site's own title search finds every version.
"""

from __future__ import annotations

import html
import re
from pathlib import Path

from .http import Http, HttpError
from .models import AuthError, Candidate, ProviderError, Query

BASE_URL = "https://napisy24.pl"

_TAG_RE = re.compile(r"<[^>]+>")
_BR_RE = re.compile(r"<br\s*/?>", re.IGNORECASE)


def _column(block: str, cls: str) -> list[str]:
    """Values of one info column, split on <br>."""
    m = re.search(rf'<div class="{cls}"[^>]*>(.*?)</div>', block, re.S)
    if not m:
        return []
    return [html.unescape(_TAG_RE.sub("", part)).strip() for part in _BR_RE.split(m.group(1))]


def _value(values: list[str], i: int) -> str:
    return values[i] if i < len(values) else ""


def _int(text: str) -> int | None:
    digits = re.sub(r"[^\d]", "", text or "")
    return int(digits) if digits else None


def _float(text: str) -> float | None:
    m = re.search(r"\d+(?:[.,]\d+)?", text or "")
    return float(m.group(0).replace(",", ".")) if m else None


def _megabytes(text: str) -> int | None:
    mb = _float(text) if "MB" in (text or "") else None
    return int(mb * 1024 * 1024) if mb else None


def _releases(raw: str) -> list[str]:
    parts = re.split(r"<br\s*/?>|&lt;br\s*/?&gt;|;|\n", html.unescape(raw or ""))
    return [p.strip() for p in parts if p.strip()]


def parse_series_results(results: list, query: Query) -> list[Candidate]:
    """The JSON of /run/pages/serial_napis.php: one entry per subtitle, HTML details in 'table'."""
    out = []
    for item in results or []:
        if not isinstance(item, dict) or not item.get("napisid"):
            continue
        table = item.get("table") or ""
        m = re.search(r'data-wydanie="([^"]*)"', table)
        info = _column(table, "infoColumn2tab")  # year, duration, resolution, fps, file size, ...
        people = _column(table, "infoColumn4")  # translation, adjustment, correction, -, version, downloads
        author = ", ".join(dict.fromkeys(p for p in people[:3] if p)) or None
        out.append(
            Candidate(
                provider="napisy24",
                id=str(item["napisid"]),
                title=str(item.get("serial") or query.title or "").strip(),
                releases=_releases(m.group(1)) if m else [],
                fps=_float(_value(info, 3)),
                video_size=_megabytes(_value(info, 4)),
                duration=_value(info, 1) or None,
                downloads=_int(str(item.get("pobran") or "")) or _int(_value(people, 5)),
                author=author,
                year=_int(_value(info, 0)),
                season=query.season,
                episode=query.episode,
            )
        )
    return out


def parse_movie_results(page: str, query: Query) -> list[Candidate]:
    """The HTML of /szukaj?typ=1: one div.tbl[data-napis-id] per subtitle."""
    out = []
    starts = [m for m in re.finditer(r'<div class="tbl" data-napis-id="(\d+)"', page)]
    for n, m in enumerate(starts):
        block = page[m.start() : starts[n + 1].start() if n + 1 < len(starts) else len(page)]
        flag = re.search(r"/images/flags/(\w+)\.png", block)
        if flag and flag.group(1).lower() != query.language:
            continue
        title = re.search(r'class="uu_oo_uu"[^>]*>([^<]*)<', block)
        imdb = re.search(r'data-imdb="(tt\d+)"', block)
        releases = re.search(r'data-releases="([^"]*)"', block)
        info = _column(block, "infoColumn2")  # year, duration, resolution, fps, file size, genre, version
        people = _column(block, "infoColumn4")  # translation, adjustment, correction, rating, date, update
        author = ", ".join(dict.fromkeys(p for p in people[:3] if p)) or None
        candidate = Candidate(
            provider="napisy24",
            id=m.group(1),
            title=html.unescape(title.group(1)).strip() if title else "",
            releases=_releases(releases.group(1)) if releases else [],
            fps=_float(_value(info, 3)),
            video_size=_megabytes(_value(info, 4)),
            duration=_value(info, 1) if _value(info, 1) not in ("", "00:00:00") else None,
            author=author,
            year=_int(_value(info, 0)),
            imdb_id=imdb.group(1) if imdb else None,
        )
        if query.imdb_id and candidate.imdb_id and candidate.imdb_id != query.imdb_id:
            continue
        if query.year and candidate.year and abs(candidate.year - query.year) > 1:
            continue
        out.append(candidate)
    return out


def title_variants(title: str) -> list[str]:
    """The title as given, then without a year / country suffix, without a leading article, and the
    main title alone ("Birdman or (The Unexpected Virtue of Ignorance)" -> "Birdman"; the site's
    firewall answers 403 to a bracket in the middle, and its search wants the short title anyway)."""
    variants = [title.strip()]
    plain = re.sub(r"\s*[\(\[][^)\]]*[\)\]]\s*$", "", title).strip()
    plain = re.sub(r"\s+(or|aka)$", "", plain, flags=re.IGNORECASE)
    variants.append(plain)
    variants.append(re.sub(r"^(the|a|an)\s+", "", plain, flags=re.IGNORECASE))
    variants.append(plain.replace("&", "and"))
    head = re.split(r"\s+or\s+[\(\[]|\s*[\(\[]|:\s|\s+-\s+", title.strip(), maxsplit=1)[0].strip()
    if len(head) >= 3:
        variants.append(head)
    return [v for v in dict.fromkeys(variants) if v]


class Napisy24:
    name = "napisy24"

    def __init__(self, username: str, password: str, data_dir: Path, http: Http | None = None):
        self.username = username
        self.password = password
        self.http = http or Http(cookie_file=data_dir / "napisy24.cookies", min_interval=1.0)

    # -------------------------------------------------------------- search

    def search(self, query: Query) -> list[Candidate]:
        if not query.title:
            return []
        # A variant the site refuses (HTTP 403 from its firewall) must not stop the others.
        first_error: ProviderError | None = None
        answered = False
        for title in title_variants(query.title):
            try:
                found = self._search_series(title, query) if query.is_episode else self._search_movie(title, query)
            except ProviderError as err:
                first_error = first_error or err
                continue
            answered = True
            if found:
                return found
        if first_error and not answered:
            raise first_error
        return []

    def _search_series(self, title: str, query: Query) -> list[Candidate]:
        try:
            r = self.http.post(
                f"{BASE_URL}/run/pages/serial_napis.php",
                data={"serial": title.lower(), "sezon": query.season, "epizod": query.episode},
            )
        except HttpError as err:
            raise ProviderError(f"napisy24 search failed: {err}") from err
        if not r.ok:
            raise ProviderError(f"napisy24 search failed: HTTP {r.status}")
        body = r.text().strip()
        if not body or body in ("null", "[]", "0"):
            return []
        try:
            results = r.json()
        except ValueError as err:
            raise ProviderError("napisy24 sent an unexpected answer to the series search (site changed?)") from err
        return parse_series_results(results if isinstance(results, list) else [], query)

    def _search_movie(self, title: str, query: Query) -> list[Candidate]:
        try:
            r = self.http.get(f"{BASE_URL}/szukaj", params={"page": 1, "lang": 0, "search": title, "typ": 1})
        except HttpError as err:
            raise ProviderError(f"napisy24 search failed: {err}") from err
        if not r.ok:
            raise ProviderError(f"napisy24 search failed: HTTP {r.status}")
        return parse_movie_results(r.text(), query)

    # -------------------------------------------------------------- account

    def login(self) -> None:
        if not (self.username and self.password):
            raise AuthError("napisy24 needs a (free) account to download: set the login in Settings")
        self.http.clear_cookies()
        try:
            form_page = self.http.get(f"{BASE_URL}/cb-login").text()
            form = re.search(r'<form[^>]*id="login-form".*?</form>', form_page, re.S)
            if not form:
                raise ProviderError("napisy24 login form not found (site changed?)")
            data = {
                m.group(1): html.unescape(m.group(2))
                for m in re.finditer(r'<input type="hidden" name="([^"]+)" value="([^"]*)"', form.group(0))
            }
            data.update({"username": self.username, "passwd": self.password, "remember": "yes", "Submit": ""})
            page = self.http.post(f"{BASE_URL}/cb-login", data=data, headers={"Referer": f"{BASE_URL}/cb-login"})
        except HttpError as err:
            raise ProviderError(f"napisy24 login failed: {err}") from err
        if "/cb-logout" not in page.text():
            raise AuthError("napisy24 rejected the login (check the user name and password in Settings)")
        self.http.save_cookies()

    def check(self) -> str:
        self.login()
        return f"logged in as {self.username}"

    # -------------------------------------------------------------- download

    def _fetch(self, candidate: Candidate):
        return self.http.get(
            f"{BASE_URL}/download", params={"napisId": candidate.id, "typ": "sru"}, headers={"Referer": BASE_URL}
        )

    def download(self, candidate: Candidate) -> list[tuple[str, bytes]]:
        try:
            r = self._fetch(candidate)
            if not (r.ok and r.body[:2] == b"PK"):
                self.login()
                r = self._fetch(candidate)
        except HttpError as err:
            raise ProviderError(f"napisy24 download failed: {err}") from err
        if not r.ok or r.body[:2] != b"PK":
            raise ProviderError(f"napisy24 download failed: HTTP {r.status}, {r.headers.get('content-type', '?')}")
        self.http.save_cookies()
        name = re.search(r'filename="?([^";]+)', r.headers.get("content-disposition", ""))
        return [(name.group(1) if name else f"napisy24-{candidate.id}.zip", r.body)]
