#pragma once
#include <cstdint>

namespace watchledger {
using Space = std::uint64_t;
constexpr Space MiB = 1024 * 1024;
constexpr Space MaxSaved = 2000, MaxPending = 500, TargetBytes = 32 * MiB;
enum class Pressure { Normal, Warn, Critical, Stop };

inline Pressure pressure(Space saved, Space pending, Space bytes, Space free) {
    // Reserve capacity for an atomic full-file rewrite, even while under target.
    if (saved >= MaxSaved || pending >= MaxPending || bytes >= TargetBytes ||
        free <= 32 * MiB + bytes) return Pressure::Stop;
    if (saved >= MaxSaved * 95 / 100 || pending >= MaxPending * 95 / 100 ||
        bytes >= TargetBytes * 95 / 100 || free <= 64 * MiB + bytes)
        return Pressure::Critical;
    if (saved >= MaxSaved * 80 / 100 || pending >= MaxPending * 80 / 100 ||
        bytes >= TargetBytes * 80 / 100 || free <= 128 * MiB + bytes)
        return Pressure::Warn;
    return Pressure::Normal;
}
inline bool canPrune(int httpStatus, bool verifiedMarker, bool unchanged, bool pendingOrActive, Pressure now) {
    return httpStatus == 204 && verifiedMarker && unchanged && !pendingOrActive && now >= Pressure::Critical;
}
}
