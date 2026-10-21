"""Small HTTP client on the standard library: cookies (optionally kept on disk), polite per-host
throttling and retries for network errors and 5xx responses."""

from __future__ import annotations

import http.cookiejar
import json
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path

USER_AGENT = "Mozilla/5.0 (compatible; Subsyncarr++/0.1)"


class HttpError(RuntimeError):
    """The server could not be reached (after retries)."""


@dataclass
class Response:
    status: int
    headers: dict[str, str]
    body: bytes
    url: str

    @property
    def ok(self) -> bool:
        return 200 <= self.status < 300

    def text(self) -> str:
        return self.body.decode("utf-8", errors="replace")

    def json(self):
        return json.loads(self.body.decode("utf-8", errors="replace"))


class Http:
    def __init__(
        self,
        cookie_file: Path | None = None,
        min_interval: float = 1.0,
        timeout: float = 30.0,
        retries: int = 2,
        user_agent: str = USER_AGENT,
    ):
        self.cookie_file = cookie_file
        self.jar = http.cookiejar.LWPCookieJar(str(cookie_file)) if cookie_file else http.cookiejar.CookieJar()
        if cookie_file and cookie_file.exists():
            try:
                self.jar.load(ignore_discard=True)  # type: ignore[attr-defined]
            except (OSError, http.cookiejar.LoadError):
                pass
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
        self.min_interval = min_interval
        self.timeout = timeout
        self.retries = retries
        self.user_agent = user_agent
        self._last: dict[str, float] = {}

    def _throttle(self, url: str) -> None:
        host = urllib.parse.urlsplit(url).hostname or ""
        wait = self._last.get(host, 0.0) + self.min_interval - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        self._last[host] = time.monotonic()

    def request(
        self,
        method: str,
        url: str,
        params: dict | None = None,
        data: dict | None = None,
        json_body: dict | None = None,
        headers: dict[str, str] | None = None,
    ) -> Response:
        if params:
            url = f"{url}{'&' if '?' in url else '?'}{urllib.parse.urlencode(params)}"
        body = None
        all_headers = {"User-Agent": self.user_agent, "Accept-Language": "pl,en;q=0.8"}
        if data is not None:
            body = urllib.parse.urlencode(data).encode("utf-8")
            all_headers["Content-Type"] = "application/x-www-form-urlencoded"
        elif json_body is not None:
            body = json.dumps(json_body).encode("utf-8")
            all_headers["Content-Type"] = "application/json"
        all_headers.update(headers or {})

        last_error: Exception | None = None
        for attempt in range(self.retries + 1):
            if attempt:
                time.sleep(2.0 * attempt)
            self._throttle(url)
            req = urllib.request.Request(url, data=body, headers=all_headers, method=method)
            try:
                with self.opener.open(req, timeout=self.timeout) as r:
                    response = Response(r.status, {k.lower(): v for k, v in r.headers.items()}, r.read(), r.geturl())
            except urllib.error.HTTPError as err:
                response = Response(err.code, {k.lower(): v for k, v in (err.headers or {}).items()}, err.read(), url)
            except (urllib.error.URLError, socket.timeout, TimeoutError, ConnectionError) as err:
                last_error = err
                continue
            if response.status == 429 and attempt < self.retries:
                # Rate limited: wait as asked (capped), then try again.
                retry_after = response.headers.get("retry-after", "")
                time.sleep(min(30.0, float(retry_after)) if retry_after.isdigit() else 5.0 * (attempt + 1))
                last_error = HttpError(f"HTTP 429 (rate limited) from {urllib.parse.urlsplit(url).hostname}")
                continue
            if response.status >= 500 and attempt < self.retries:
                last_error = HttpError(f"HTTP {response.status} from {urllib.parse.urlsplit(url).hostname}")
                continue
            return response
        reason = getattr(last_error, "reason", last_error)
        raise HttpError(f"{urllib.parse.urlsplit(url).hostname}: {reason}")

    def get(self, url: str, **kw) -> Response:
        return self.request("GET", url, **kw)

    def post(self, url: str, **kw) -> Response:
        return self.request("POST", url, **kw)

    def save_cookies(self) -> None:
        if self.cookie_file is None:
            return
        try:
            self.cookie_file.parent.mkdir(parents=True, exist_ok=True)
            self.jar.save(ignore_discard=True)  # type: ignore[attr-defined]
        except OSError:
            pass

    def clear_cookies(self) -> None:
        self.jar.clear()
        self.save_cookies()
