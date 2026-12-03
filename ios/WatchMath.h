#pragma once
#include <cmath>
#include <algorithm>

// All inputs/outputs are milliseconds; rate is 1000 for 1×.
namespace watchledger {
enum Kind { Nothing, Watch, Seek };
struct Sample { long long t, pos; int rate; bool playing; };
struct Interval { Kind kind; long long wall; };
inline Interval classify(const Sample &a, const Sample &b) {
    const auto dt = b.t - a.t;
    const auto dp = b.pos - a.pos;
    if (dt <= 0 || dt > 1100) return {Nothing, 0};
    const auto maxRate = std::max(a.rate, b.rate);
    const double expected = dt * maxRate / 1000.0;
    if (dp < -125 || (maxRate > 0 && dp > expected + 500) || dp > dt * 16 + 500)
        return {Seek, 0};
    if (!a.playing || !b.playing || a.rate <= 0 || a.rate != b.rate || dp <= 0 ||
        dp < expected * 0.55 || dp > expected * 1.45 + 60)
        return {Nothing, 0};
    return {Watch, dt};
}
}
