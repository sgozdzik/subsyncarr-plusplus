"""Finding subtitles: provider parsing (real napisy24 markup, trimmed), hashes, archives, ranking,
and the find flow with fake providers and a fake aligner (no network, no model)."""

import io
import json
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest

from claudesynchro.config import Settings
from claudesynchro.subsearch import finder
from claudesynchro.subsearch.archive import pick_file, subtitle_files
from claudesynchro.subsearch.hashes import napiprojekt_subhash, opensubtitles_hash
from claudesynchro.subsearch.models import Candidate, ProviderError, Query
from claudesynchro.subsearch.napisy24 import parse_movie_results, parse_series_results, title_variants
from claudesynchro.subsearch.opensubtitles import parse_results
from claudesynchro.subsearch.rank import rank, release_match

SERIES_TABLE = """<div class="moreInfo">
  <div style="padding: 0 0 5px 17px;"><h6 data-wydanie="720p.BluRay.x264-REWARD; DVDRip.XviD-ORPHEUS">720p</h6></div>
  <div class="infoColumn1tab"><span>Rok produkcji: </span><br></div>
  <div class="infoColumn2tab">
    2008<br>
    00:58:06<br>
    624x352<br>
    23.976<br>
    351.01 MB<br>
    jest
  </div>
  <div class="infoColumn3"><span>Tłumaczenie:</span><br></div>
  <div class="infoColumn4">
    rarehare<br>
    laciu89<br>
    rarehare<br>
    <br>
    1.0<br>2572<br>
  </div>
  <div class="infoColumn5"><a href="/download?napisId=79525&typ=sru">SubRip (UTF-8)</a></div>
</div>"""

MOVIE_PAGE = """
<div class="tbl" data-napis-id="72752">  <div class="uu_oo_uu" style="display:none;">Inception</div>
  <div class="poster" data-imdb="tt1375666"></div>
  <div class="subtitle"><div class="sub" data-releases="720p.BRRip.XviD.AC3-ELiTE"><h3>720p</h3></div>
  <img src="/images/flags/pl.png" class="lang" /></div>
  <div class="infoColumn2">
    2010<br>
    00:00:00<br>
    <br>
    23.976<br>
    0 MB<br>  Akcja<br>
    1.0  </div>
  <div class="infoColumn4">Thorek19<br><br>djdzon<br></div>
</div>
<div class="tbl" data-napis-id="99"><div class="uu_oo_uu">Inception</div>
  <div class="poster" data-imdb="tt9999999"></div>
  <div class="sub" data-releases="Other.Film-GRP"></div><img src="/images/flags/pl.png" />
  <div class="infoColumn2">2010<br></div>
</div>
<div class="tbl" data-napis-id="100"><div class="uu_oo_uu">Inception</div>
  <div class="sub" data-releases="English.Subs"></div><img src="/images/flags/en.png" />
  <div class="infoColumn2">2010<br></div>
</div>"""


def test_napisy24_series_results():
    results = [{"napisid": "79525", "akcje": "", "serial": "breaking bad 1x01", "pobran": "2572", "table": SERIES_TABLE}]
    [c] = parse_series_results(results, Query(title="Breaking Bad", season=1, episode=1))
    assert c.key == "napisy24:79525"
    assert c.releases == ["720p.BluRay.x264-REWARD", "DVDRip.XviD-ORPHEUS"]
    assert c.fps == 23.976 and c.year == 2008 and c.downloads == 2572
    assert c.video_size == int(351.01 * 1024 * 1024)
    assert c.author == "rarehare, laciu89"
    assert (c.season, c.episode) == (1, 1)


def test_napisy24_movie_results_filter_imdb_and_language():
    found = parse_movie_results(MOVIE_PAGE, Query(title="Inception", year=2010, imdb_id="tt1375666"))
    assert [c.id for c in found] == ["72752"]
    c = found[0]
    assert c.releases == ["720p.BRRip.XviD.AC3-ELiTE"] and c.imdb_id == "tt1375666"
    assert c.video_size is None and c.duration is None and c.fps == 23.976
    # Without an IMDb id both Polish entries are kept, the English one is not.
    assert [c.id for c in parse_movie_results(MOVIE_PAGE, Query(title="Inception"))] == ["72752", "99"]


def test_title_variants():
    assert title_variants("The Office (US)") == ["The Office (US)", "The Office", "Office"]
    assert title_variants("Law & Order") == ["Law & Order", "Law and Order"]
    assert title_variants("Birdman or (The Unexpected Virtue of Ignorance)")[-1] == "Birdman"
    assert title_variants("Mission: Impossible - Fallout")[-1] == "Mission"
    assert "Star Wars" in title_variants("Star Wars: Andor")



def test_opensubtitles_results():
    payload = {
        "data": [
            {
                "attributes": {
                    "language": "pl",
                    "download_count": 120,
                    "fps": 23.976,
                    "release": "Show.S01E02.1080p.WEB-DL-NTb",
                    "moviehash_match": True,
                    "machine_translated": False,
                    "uploader": {"name": "kasia"},
                    "feature_details": {"title": "Pilot 2", "year": 2020, "imdb_id": 1234567, "season_number": 1, "episode_number": 2},
                    "files": [{"file_id": 555, "file_name": "show.s01e02.srt"}],
                }
            },
            {"attributes": {"language": "pl", "feature_details": {"season_number": 1, "episode_number": 3}, "files": [{"file_id": 1}]}},
            {"attributes": {"language": "en", "files": [{"file_id": 2}]}},
        ]
    }
    [c] = parse_results(payload, Query(title="Show", season=1, episode=2))
    assert c.key == "opensubtitles:555" and c.hash_match and c.imdb_id == "tt1234567"
    assert c.data == {"file_id": 555, "file_name": "show.s01e02.srt"}


def test_napiprojekt_subhash_matches_reference_implementation():
    # Values from subliminal's get_subhash.
    assert napiprojekt_subhash("d41d8cd98f00b204e9800998ecf8427e") == "8030b"
    assert napiprojekt_subhash("9e107d9d372bb6826bd81d3542a419d6") == "e0287"


def test_opensubtitles_hash(tmp_path):
    zeros = tmp_path / "zeros.bin"
    zeros.write_bytes(b"\0" * 131072)
    assert opensubtitles_hash(zeros) == "0000000000020000"
    small = tmp_path / "small.bin"
    small.write_bytes(b"x" * 100)
    assert opensubtitles_hash(small) is None


def _zip(files: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, data in files.items():
            zf.writestr(name, data)
    return buf.getvalue()


def test_archive_extracts_and_picks_the_episode():
    data = _zip(
        {
            "Show.S01E01.srt": b"1\n00:00:01,000 --> 00:00:02,000\nA\n",
            "Show.S01E02.srt": b"1\n00:00:01,000 --> 00:00:02,000\nB\n",
            "__MACOSX/._Show.S01E02.srt": b"junk",
            "readme.nfo": b"x",
        }
    )
    files = subtitle_files("pack.zip", data)
    assert sorted(n for n, _ in files) == ["Show.S01E01.srt", "Show.S01E02.srt"]
    assert pick_file(files, Query(season=1, episode=2))[0] == "Show.S01E02.srt"
    with pytest.raises(ProviderError):
        pick_file(files, Query(season=1, episode=5))
    assert subtitle_files("a.txt", b"{1}{2}Hej") == [("a.txt", b"{1}{2}Hej")]
    with pytest.raises(ProviderError):
        subtitle_files("a.rar", b"Rar!\x1a\x07\x00")


def test_release_match_and_rank():
    video = "Show.S01E02.1080p.WEB-DL.DDP5.1.H.264-NTb.mkv"
    score, why = release_match(video, "Show.S01E02.1080p.WEB-DL-NTb")
    assert score == 35 and "group ntb" in why
    assert release_match(video, "Show.S01E02.720p.HDTV.x264-KILLERS")[0] == 0
    query = Query(title="Show", season=1, episode=2, video=Path(video), video_size=1_000_000_000, video_fps=23.976)
    ranked = rank(
        [
            Candidate("napisy24", "1", releases=["Show.S01E02.720p.HDTV.x264-KILLERS"], downloads=5000),
            Candidate("napisy24", "2", releases=["Show.S01E02.1080p.WEB-DL-NTb"], fps=23.976, downloads=10),
            Candidate("napiprojekt", "abc", hash_match=True),
            Candidate("opensubtitles", "3", releases=["x"], flags=["machine-translated"], downloads=10**6),
            Candidate("napisy24", "4", video_size=1_000_008_000),
            Candidate("napisy24", "5", video_size=1_000_500_000),
        ],
        query,
    )
    assert [c.id for c in ranked] == ["abc", "4", "2", "1", "5", "3"]
    assert "same file size" in ranked[1].hints and "same frame rate" in ranked[2].hints


# ---------------------------------------------------------------------------
# find() with fakes
# ---------------------------------------------------------------------------

SRT_PL = "".join(
    f"{i}\n00:00:{i:02d},000 --> 00:00:{i:02d},900\nTo jest linia numer {i}, nie wiem czy się uda, ale jest dobrze.\n\n"
    for i in range(1, 40)
)
SRT_EN = "".join(
    f"{i}\n00:00:{i:02d},000 --> 00:00:{i:02d},900\nThis is line number {i}, and you know what the thing is.\n\n"
    for i in range(1, 40)
)


class FakeProvider:
    name = "fake"

    def __init__(self, files: dict[str, str], results: list[Candidate] | None = None):
        self.files = files
        self.results = results or []
        self.downloads = []

    def search(self, query):
        return list(self.results)

    def download(self, c):
        self.downloads.append(c.id)
        if c.id not in self.files:
            raise ProviderError("gone")
        return [(f"{c.id}.srt", self.files[c.id].encode("utf-8"))]


@pytest.fixture
def fake_pipeline(monkeypatch, tmp_path):
    """No ffprobe, no model: confidence comes from the candidate's first line."""
    info = SimpleNamespace(fps=23.976, duration=60.0, path=str(tmp_path / "v.mkv"), of_type=lambda kind: [])
    monkeypatch.setattr(finder, "probe", lambda video: info)
    monkeypatch.setattr(finder, "prepare", lambda *a, **k: SimpleNamespace(reference=SimpleNamespace(label="ref")))
    confidences = {}

    def align_to(prep, cues, settings, log):
        return SimpleNamespace(confidence=confidences[cues[0].text], cuts=[], assignment=[], speed=1.0)

    monkeypatch.setattr(finder, "align_to", align_to)
    monkeypatch.setattr(finder, "summarize", lambda alignment, reference, filled=0: f"confidence {alignment.confidence:.0%}")

    def finish(prep, sub, subtitle, output, lang, alignment, settings, log, started, extra=None):
        output.write_text("synced", encoding="utf-8")
        return SimpleNamespace(output=str(output), message="synced")

    monkeypatch.setattr(finder, "finish", finish)
    video = tmp_path / "Show.S01E02.mkv"
    video.write_bytes(b"\0" * 1000)
    return video, confidences


def variant(text: str, first: str) -> str:
    return text.replace("To jest linia numer 1,", first, 1)


def test_find_picks_best_by_content(fake_pipeline, tmp_path):
    video, confidences = fake_pipeline
    files = {
        "a": variant(SRT_PL, "Wariant A,"),
        "b": variant(SRT_PL, "Wariant B,"),
        "c": variant(SRT_PL, "Wariant C,"),
        "en": SRT_EN,
    }
    confidences.update({"Wariant A, nie wiem czy się uda, ale jest dobrze.": 0.3, "Wariant B, nie wiem czy się uda, ale jest dobrze.": 0.8, "Wariant C, nie wiem czy się uda, ale jest dobrze.": 0.7})
    provider = FakeProvider(files, [Candidate("fake", i, downloads=n) for i, n in (("a", 3), ("en", 2), ("b", 1), ("c", 0))])
    out = tmp_path / "Show.S01E02.pl.srt"
    result = finder.find(video, Query(title="Show", season=1, episode=2), out, Settings(), [provider], lambda m: None)
    assert result.status == "found" and result.confidence == 0.8
    assert result.chosen["id"] == "b"
    statuses = {t["id"]: (t["status"], t.get("message", "")) for t in result.tried}
    assert statuses["en"] == ("rejected", "language is en")
    assert statuses["a"][0] == "rejected" and statuses["b"][0] == "chosen"
    assert "Wariant B" in out.read_text(encoding="utf-8")
    assert (tmp_path / "Show.S01E02.pl.claudesynchro.srt").read_text() == "synced"


def test_find_rejects_everything_below_the_minimum_and_respects_exclusions(fake_pipeline, tmp_path):
    video, confidences = fake_pipeline
    confidences["Wariant A, nie wiem czy się uda, ale jest dobrze."] = 0.4
    provider = FakeProvider({"a": variant(SRT_PL, "Wariant A,")}, [Candidate("fake", "a"), Candidate("fake", "gone")])
    out = tmp_path / "out.pl.srt"
    result = finder.find(video, Query(title="Show", season=1, episode=2), out, Settings(), [provider], lambda m: None)
    assert result.status == "not_found" and result.confidence == 0.4 and not out.exists()
    assert {t["id"]: t["status"] for t in result.tried} == {"a": "rejected", "gone": "download_error"}

    again = finder.find(
        video, Query(title="Show"), out, Settings(), [provider], lambda m: None, exclude={"fake:a", "fake:gone"}
    )
    assert again.status == "no_candidates" and "checked before" in again.message


def test_find_stops_early_and_does_not_overwrite(fake_pipeline, tmp_path):
    video, confidences = fake_pipeline
    confidences.update({"Wariant A, nie wiem czy się uda, ale jest dobrze.": 0.95, "Wariant B, nie wiem czy się uda, ale jest dobrze.": 0.99})
    provider = FakeProvider(
        {"a": variant(SRT_PL, "Wariant A,"), "b": variant(SRT_PL, "Wariant B,")},
        [Candidate("fake", "a", downloads=10), Candidate("fake", "b")],
    )
    out = tmp_path / "x.pl.srt"
    result = finder.find(video, Query(title="Show"), out, Settings(), [provider], lambda m: None)
    assert result.status == "found" and provider.downloads == ["a"]
    assert finder.find(video, Query(title="Show"), out, Settings(), [provider], lambda m: None).status == "exists"


def test_find_skips_videos_with_embedded_subtitles(fake_pipeline, monkeypatch, tmp_path):
    video, _ = fake_pipeline
    stream = SimpleNamespace(language="pl", forced=False)
    info = SimpleNamespace(fps=25.0, of_type=lambda kind: [stream] if kind == "subtitle" else [])
    monkeypatch.setattr(finder, "probe", lambda v: info)
    result = finder.find(video, Query(title="Show"), tmp_path / "x.pl.srt", Settings(), [], lambda m: None)
    assert result.status == "embedded" and result.exit_code == 3


def test_candidate_roundtrip():
    c = Candidate("napisy24", "1", releases=["A"], data={"x": 1})
    d = json.loads(json.dumps(c.to_dict()))
    assert d["key"] == "napisy24:1"
    assert Candidate.from_dict(d) == c


def test_napisy24_tries_the_next_title_when_the_site_refuses_one(tmp_path):
    from claudesynchro.subsearch.models import Candidate, ProviderError, Query
    from claudesynchro.subsearch.napisy24 import Napisy24

    class Site(Napisy24):
        asked: list[str] = []

        def _search_movie(self, title, query):
            self.asked.append(title)
            if "(" in title:
                raise ProviderError("napisy24 search failed: HTTP 403")
            return [Candidate(provider="napisy24", id="1", title=title)]

    site = Site("", "", tmp_path)
    found = site.search(Query(title="Birdman or (The Unexpected Virtue of Ignorance)", language="pl"))
    assert [c.title for c in found] == ["Birdman"]
    assert site.asked == ["Birdman or (The Unexpected Virtue of Ignorance)", "Birdman"]

    class Down(Napisy24):
        def _search_movie(self, title, query):
            raise ProviderError("napisy24 search failed: HTTP 503")

    import pytest

    with pytest.raises(ProviderError):
        Down("", "", tmp_path).search(Query(title="Birdman", language="pl"))
