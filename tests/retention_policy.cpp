#include "../ios/RetentionPolicy.h"
#include <cassert>
#include <iostream>
using namespace watchledger;

int main() {
    const auto free = 1024 * MiB;
    // Raised limits: the old 2,000-session warning case is now Normal.
    assert(MaxSaved == 100000 && MaxPending == 10000 && TargetBytes == 512 * MiB);
    assert(pressure(1706, 0, 0, free) == Pressure::Normal);
    assert(pressure(79999, 7999, 0, free) == Pressure::Normal);
    assert(pressure(80000, 0, 0, free) == Pressure::Warn);
    assert(pressure(0, 8000, 0, free) == Pressure::Warn);
    assert(pressure(0, 0, TargetBytes * 80 / 100, free) == Pressure::Warn);
    assert(pressure(95000, 0, 0, free) == Pressure::Critical);
    assert(pressure(0, 9500, 0, free) == Pressure::Critical);
    assert(pressure(100000, 0, 0, free) == Pressure::Stop);
    assert(pressure(0, 10000, 0, free) == Pressure::Stop);
    // Warning reasons identify which limit is driving the pressure.
    assert(pressureReasons(1706, 0, 0, free) == ReasonNone);
    assert(pressureReasons(80000, 0, 0, free) == ReasonSavedCount);
    assert(pressureReasons(0, 8000, 0, free) == ReasonPendingCount);
    assert(pressureReasons(0, 0, TargetBytes, free) == ReasonBytes);
    assert(pressureReasons(0, 0, 20 * MiB, 148 * MiB) == ReasonFreeSpace);
    assert(pressureReasons(80000, 8000, TargetBytes, 0) ==
           (ReasonSavedCount | ReasonPendingCount | ReasonBytes | ReasonFreeSpace));
    assert(pressure(0, 0, TargetBytes, free) == Pressure::Stop);
    assert(pressure(0, 0, 20 * MiB, 148 * MiB) == Pressure::Warn);
    assert(pressure(0, 0, 20 * MiB, 84 * MiB) == Pressure::Critical);
    assert(pressure(0, 0, 20 * MiB, 52 * MiB) == Pressure::Stop);
    assert(canPrune(204, true, true, false, Pressure::Critical));
    assert(canPrune(204, true, true, false, Pressure::Stop));
    assert(!canPrune(204, false, true, false, Pressure::Stop)); // generic 204
    assert(!canPrune(204, true, false, false, Pressure::Stop)); // changed while verifying
    assert(!canPrune(204, true, true, true, Pressure::Stop)); // pending/active
    assert(!canPrune(204, true, true, false, Pressure::Warn));
    for (int code : {0, 200, 401, 403, 404, 429, 500, 503, 507})
        assert(!canPrune(code, true, true, false, Pressure::Stop));
    // Manual date-range deletion guards.
    assert(inDeleteRange(1000, 1000, 2000));
    assert(inDeleteRange(1999, 1000, 2000));
    assert(!inDeleteRange(999, 1000, 2000));
    assert(!inDeleteRange(2000, 1000, 2000)); // end day handled by caller (+1 day)
    assert(canDeleteByDate(204, true, true, false, true));
    assert(!canDeleteByDate(204, true, true, false, false)); // outside range
    assert(!canDeleteByDate(204, false, true, false, true)); // generic 204
    assert(!canDeleteByDate(204, true, false, false, true)); // changed while verifying
    assert(!canDeleteByDate(204, true, true, true, true));   // pending/active
    for (int code : {0, 200, 401, 403, 404, 429, 500, 503, 507})
        assert(!canDeleteByDate(code, true, true, false, true));
    // Configurable limits: custom thresholds drive warn/critical/stop.
    Limits custom; custom.saved = 2000; custom.pending = 500;
    custom.bytes = 32 * MiB; custom.warnPct = 50; custom.criticalPct = 90;
    assert(pressure(999, 0, 0, free, custom) == Pressure::Normal);
    assert(pressure(1000, 0, 0, free, custom) == Pressure::Warn);
    assert(pressure(1800, 0, 0, free, custom) == Pressure::Critical);
    assert(pressure(2000, 0, 0, free, custom) == Pressure::Stop);
    assert(pressureReasons(1000, 0, 0, free, custom) == ReasonSavedCount);
    Limits bad; bad.saved = 1; bad.warnPct = 99; bad.criticalPct = 50;
    assert(sanitized(bad).saved == 100 && sanitized(bad).criticalPct > sanitized(bad).warnPct);
    std::cout << "Retention thresholds and eviction guards passed\n";
}
