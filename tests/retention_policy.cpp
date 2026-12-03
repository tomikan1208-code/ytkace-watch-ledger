#include "../ios/RetentionPolicy.h"
#include <cassert>
#include <iostream>
using namespace watchledger;

int main() {
    const auto free = 1024 * MiB;
    assert(pressure(1599, 399, 0, free) == Pressure::Normal);
    assert(pressure(1600, 0, 0, free) == Pressure::Warn);
    assert(pressure(0, 400, 0, free) == Pressure::Warn);
    assert(pressure(0, 0, TargetBytes * 80 / 100, free) == Pressure::Warn);
    assert(pressure(1900, 0, 0, free) == Pressure::Critical);
    assert(pressure(0, 475, 0, free) == Pressure::Critical);
    assert(pressure(2000, 0, 0, free) == Pressure::Stop);
    assert(pressure(0, 500, 0, free) == Pressure::Stop);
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
    std::cout << "Retention thresholds and eviction guards passed\n";
}
