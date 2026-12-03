import unittest
from datetime import datetime
from analysis.summary import summarize

BASE = int(datetime.fromisoformat("2026-12-02T14:59:58+00:00").timestamp()*1000)


def session(sid, video, delta, *plays, revision=1):
    return dict(id=sid, video=video, started=BASE+delta, revision=revision,
                events=[["open", 0, 0, 0, 0]] + [["watch", *item] for item in plays])


class SummaryTest(unittest.TestCase):
    def test_repeat_actual_time_zero_open_and_day_boundary(self):
        s = [
            session("1", "A", 0, (0, 10000, 2000, 5000)),
            session("2", "A", 6000, (5000, 10000, 1000, 5000)),
            session("3", "A", 12000),
        ]
        r = summarize(s, video="A")
        a = r["videos"]["A"]
        self.assertEqual((a["watch_ms"], a["travel_ms"], a["unique_content_ms"]), (10000, 15000, 10000))
        self.assertEqual((a["played"], a["opened_only"]), (2, 1))
        self.assertEqual(a["heatmap"], [[0, 5000, 1], [5000, 10000, 2]])
        self.assertEqual(r["speed_milli_to_watch_ms"], {1000: 5000, 2000: 5000})
        self.assertEqual(r["session_start_date_to_watch_ms"], {"2026-12-02": 5000, "2026-12-03": 5000})

    def test_latest_and_rate_change_are_not_repeat(self):
        s = [
            session("1", "A", 0, (0, 1000, 1000, 1000)),
            session("1", "A", 0, (0, 1000, 1000, 1000), (1000, 3000, 2000, 1000), revision=2),
        ]
        a = summarize(list(reversed(s)), video="A")["videos"]["A"]
        self.assertEqual((a["played"], a["watch_ms"], a["heatmap"]), (1, 2000, [[0, 3000, 1]]))

    def test_transitions_skip_zero_ties_obvious_overlap_and_long_break(self):
        w = (0, 5000, 1000, 5000)
        s = [session("1", "A", 0, w), session("2", "X", 6000),
             session("3", "B", 10000, w), session("4", "C", 12000, w),
             session("5", "D", 3_000_000, w), session("6", "E", 3_000_000, w),
             session("7", "F", 3_030_000, w)]
        self.assertEqual(summarize(s)["transitions"],
                         [{"from": "A", "to": "B", "count": 1, "eligible_from": 1, "share_of_eligible": 1.0}])

    def test_latest_nonempty_metadata_does_not_change_old_video_stats(self):
        watches = [
            dict(session("1", "A", 0), title="元の動画名", channel="チャンネル"),
            dict(session("2", "A", 1000), title="新しい動画名"),
            dict(session("3", "A", 2000), title=" "),
            session("4", "B", 3000),
        ]
        result = summarize(list(reversed(watches)))["videos"]
        self.assertEqual(result["A"]["title"], "新しい動画名")
        self.assertEqual(result["A"]["channel"], "チャンネル")
        self.assertEqual(result["A"]["opened_only"], 3)
        self.assertNotIn("title", result["B"])

    def test_conflicting_same_revision_fails(self):
        with self.assertRaises(ValueError):
            summarize([session("1", "A", 0), session("1", "A", 0, (0, 10, 1000, 10))])
