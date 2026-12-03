"""Offline, JSON-only playback statistics for a WatchLedger backup."""
import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
from datetime import datetime, timezone, timedelta

EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def summarize(sessions, offset_minutes=540, max_gap_minutes=30, video=None):
    latest = {}
    for s in sessions:
        old = latest.get(s["id"])
        if old is not None:
            if (s["video"], s["started"]) != (old["video"], old["started"]):
                raise ValueError("Conflicting session identity in backup")
            if s["revision"] == old["revision"] and s != old:
                raise ValueError("Conflicting session content at the same revision")
        if old is None or s["revision"] > old["revision"]:
            latest[s["id"]] = s
    ordered = sorted(latest.values(), key=lambda s: (s["started"], s["id"]))
    zone = timezone(timedelta(minutes=offset_minutes))
    totals, by_speed, by_date = {}, Counter(), Counter()
    runs = defaultdict(Counter)
    transitions, outgoing = Counter(), Counter()
    previous = None
    # Ambiguous simultaneous starts cannot establish an order.
    at_instant = Counter(s["started"] for s in ordered if any(e[0] == "watch" for e in s["events"]))
    for s in ordered:
        v = s["video"]
        start = s["started"]
        dt = (EPOCH + timedelta(milliseconds=start)).astimezone(zone)
        day = dt.date().isoformat()
        t = totals.setdefault(v, {"watch_ms": 0, "travel_ms": 0, "played": 0, "opened_only": 0})
        # Records are ordered from oldest to newest. Empty or missing metadata
        # never erases a previously observed label.
        for key in ("title", "channel"):
            value = s.get(key)
            if isinstance(value, str) and value.strip():
                t[key] = value
        wall = travel = 0
        for kind, a, b, rate, duration in s["events"]:
            if kind != "watch":
                continue
            wall += duration
            travel += b - a
            by_speed[rate] += duration
            runs[v][a] += 1
            runs[v][b] -= 1
        by_date[day] += wall
        t["watch_ms"] += wall
        t["travel_ms"] += travel
        t["played" if wall else "opened_only"] += 1
        if v == video:
            t.setdefault("sessions", []).append({"started": dt.isoformat(), "watch_ms": wall, "travel_ms": travel})
        if not wall:
            continue
        if previous:
            prev_video, prev_start, prev_wall = previous
            gap = start - prev_start
            if (at_instant[prev_start] == at_instant[start] == 1
                    and prev_wall <= gap <= max_gap_minutes * 60_000):
                transitions[prev_video, v] += 1
                outgoing[prev_video] += 1
        previous = v, start, wall

    for v, t in totals.items():
        count = coverage = 0
        last = None
        heat = []
        for point, delta in sorted(runs[v].items()):
            if count and last is not None:
                coverage += point - last
                if v == video:
                    if heat and heat[-1][1] == last and heat[-1][2] == count:
                        heat[-1][1] = point
                    else:
                        heat.append([last, point, count])
            count += delta
            last = point
        t["unique_content_ms"] = coverage
        if v == video:
            t["heatmap"] = heat
    return {
        "time_basis": "watch_ms is actual playback; date refers to the session start",
        "transition_basis": f"consecutive played session starts within {max_gap_minutes} minutes; device and autoplay unknown",
        "speed_milli_to_watch_ms": dict(by_speed),
        "session_start_date_to_watch_ms": dict(by_date),
        "videos": {v: t for v, t in totals.items() if video is None or v == video},
        "transitions": [{"from": a, "to": b, "count": n, "eligible_from": outgoing[a],
                         "share_of_eligible": round(n / outgoing[a], 4)}
                        for (a, b), n in transitions.most_common() if video is None or a == video],
    }


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("backup", type=Path)
    p.add_argument("--video", help="Video ID: include per-session details and a playback heatmap")
    p.add_argument("--utc-offset-minutes", type=int, default=540)
    p.add_argument("--max-gap-minutes", type=int, default=30)
    a = p.parse_args()
    if not -1439 <= a.utc_offset_minutes <= 1439 or a.max_gap_minutes <= 0:
        p.error("invalid time settings")
    try:
        with a.backup.open(encoding="utf-8") as f:
            d = json.load(f)
        if isinstance(d, list):  # Local Python/SQLite server's older /export.json format.
            sessions=d
        elif isinstance(d, dict) and d.get("version")==1 and isinstance(d.get("sessions"),list):
            sessions=d["sessions"]
        else:
            raise ValueError("Unknown backup format")
        print(json.dumps(summarize(sessions, a.utc_offset_minutes, a.max_gap_minutes, a.video),
                         ensure_ascii=False, indent=2))
    except (OSError, ValueError, TypeError, KeyError, OverflowError) as exc:
        p.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()
