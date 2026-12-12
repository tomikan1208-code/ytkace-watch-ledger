#pragma once
#include <cstdint>

namespace watchledger {
using Space = std::uint64_t;
constexpr Space MiB = 1024 * 1024;
// 1 session is ~0.4 KiB on device (1,706 sessions = 0.7 MiB measured
// 2026-12-11), so 100,000 sessions is ~40 MiB of logs: effectively
// unlimited for personal use while still bounding a runaway file.
// 512 MiB byte target keeps the atomic full-file rewrite affordable.
constexpr Space MaxSaved = 100000, MaxPending = 10000, TargetBytes = 512 * MiB;
enum class Pressure { Normal, Warn, Critical, Stop };
// User-configurable limits (settings screen); defaults are the raised values.
struct Limits {
    Space saved = MaxSaved, pending = MaxPending, bytes = TargetBytes;
    unsigned warnPct = 80, criticalPct = 95;
};
inline Limits sanitized(Limits l) {
    if (l.saved < 100) l.saved = 100;
    if (l.pending < 10) l.pending = 10;
    if (l.bytes < 4 * MiB) l.bytes = 4 * MiB;
    if (l.warnPct < 1 || l.warnPct > 99) l.warnPct = 80;
    if (l.criticalPct <= l.warnPct || l.criticalPct > 100) l.criticalPct = 95;
    if (l.criticalPct <= l.warnPct) l.criticalPct = l.warnPct + 1;
    return l;
}

// Which limit is driving the pressure, so warnings can say why.
enum PressureReason : unsigned {
    ReasonNone = 0,
    ReasonSavedCount = 1,
    ReasonPendingCount = 2,
    ReasonBytes = 4,
    ReasonFreeSpace = 8,
};

inline unsigned pressureReasons(Space saved, Space pending, Space bytes, Space free, Limits raw) {
    const Limits l = sanitized(raw);
    unsigned reasons = ReasonNone;
    if (saved >= l.saved * l.warnPct / 100) reasons |= ReasonSavedCount;
    if (pending >= l.pending * l.warnPct / 100) reasons |= ReasonPendingCount;
    if (bytes >= l.bytes * l.warnPct / 100) reasons |= ReasonBytes;
    if (free <= 128 * MiB + bytes) reasons |= ReasonFreeSpace;
    return reasons;
}
inline unsigned pressureReasons(Space saved, Space pending, Space bytes, Space free) {
    return pressureReasons(saved, pending, bytes, free, Limits{});
}

inline Pressure pressure(Space saved, Space pending, Space bytes, Space free, Limits raw) {
    const Limits l = sanitized(raw);
    // Reserve capacity for an atomic full-file rewrite, even while under target.
    if (saved >= l.saved || pending >= l.pending || bytes >= l.bytes ||
        free <= 32 * MiB + bytes) return Pressure::Stop;
    if (saved >= l.saved * l.criticalPct / 100 || pending >= l.pending * l.criticalPct / 100 ||
        bytes >= l.bytes * l.criticalPct / 100 || free <= 64 * MiB + bytes)
        return Pressure::Critical;
    if (pressureReasons(saved, pending, bytes, free, l) != ReasonNone)
        return Pressure::Warn;
    return Pressure::Normal;
}
inline Pressure pressure(Space saved, Space pending, Space bytes, Space free) {
    return pressure(saved, pending, bytes, free, Limits{});
}
inline bool canPrune(int httpStatus, bool verifiedMarker, bool unchanged, bool pendingOrActive, Pressure now) {
    return httpStatus == 204 && verifiedMarker && unchanged && !pendingOrActive && now >= Pressure::Critical;
}

// Manual date-range deletion: only sessions the cloud confirmed it holds
// (same or newer revision, verified marker) may be removed from the device.
// Pending (unsent) and currently-recording sessions are never deletable.
inline bool inDeleteRange(std::int64_t startedMs, std::int64_t fromMs, std::int64_t toMs) {
    return startedMs >= fromMs && startedMs < toMs;
}
inline bool canDeleteByDate(int httpStatus, bool verifiedMarker, bool unchanged,
                            bool pendingOrActive, bool inRange) {
    return inRange && httpStatus == 204 && verifiedMarker && unchanged && !pendingOrActive;
}
}
