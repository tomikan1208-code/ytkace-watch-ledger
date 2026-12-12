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

// Which limit is driving the pressure, so warnings can say why.
enum PressureReason : unsigned {
    ReasonNone = 0,
    ReasonSavedCount = 1,
    ReasonPendingCount = 2,
    ReasonBytes = 4,
    ReasonFreeSpace = 8,
};

inline unsigned pressureReasons(Space saved, Space pending, Space bytes, Space free) {
    unsigned reasons = ReasonNone;
    if (saved >= MaxSaved * 80 / 100) reasons |= ReasonSavedCount;
    if (pending >= MaxPending * 80 / 100) reasons |= ReasonPendingCount;
    if (bytes >= TargetBytes * 80 / 100) reasons |= ReasonBytes;
    if (free <= 128 * MiB + bytes) reasons |= ReasonFreeSpace;
    return reasons;
}

inline Pressure pressure(Space saved, Space pending, Space bytes, Space free) {
    // Reserve capacity for an atomic full-file rewrite, even while under target.
    if (saved >= MaxSaved || pending >= MaxPending || bytes >= TargetBytes ||
        free <= 32 * MiB + bytes) return Pressure::Stop;
    if (saved >= MaxSaved * 95 / 100 || pending >= MaxPending * 95 / 100 ||
        bytes >= TargetBytes * 95 / 100 || free <= 64 * MiB + bytes)
        return Pressure::Critical;
    if (pressureReasons(saved, pending, bytes, free) != ReasonNone)
        return Pressure::Warn;
    return Pressure::Normal;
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
