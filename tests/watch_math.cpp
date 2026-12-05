#include "../ios/WatchMath.h"
#include <cassert>
#include <iostream>
using namespace watchledger;
int main() {
    const Sample start = {1000,0,1000,true};
    assert(classify(start,{1250,250,1000,true}).kind==Watch);
    assert(classify({1000,0,2000,true},{1250,500,2000,true}).wall==250);
    assert(classify(start,{1250,250,2000,true}).kind==Nothing);
    assert(classify(start,{1250,0,1000,true}).kind==Nothing);
    assert(classify(start,{1250,250,1000,false}).kind==Nothing);
    assert(classify(start,{1250,10250,1000,true}).kind==Seek);
    assert(classify({1000,20000,1000,true},{1250,10000,1000,true}).kind==Seek);
    assert(classify(start,{2500,1500,1000,true}).kind==Nothing);
    assert(classify({1000,4000,1000,false},{1250,12000,1000,false}).kind==Seek);
    assert(classify({1000,0,0,true},{1250,250,0,true}).kind==Nothing);
    assert(measuredPauseStep({1000,0,1000,false},{1250,0,1000,false},true)==250);
    assert(measuredPauseStep({1000,0,1000,false},{2000,0,1000,true},true)==1000);
    assert(measuredPauseStep({1000,0,1000,false},{100000,0,1000,false},true)==0);
    assert(measuredPauseStep({1000,0,1000,false},{1250,0,1000,false},false)==0);
    std::cout << "10 watch classification cases passed\n";
}
