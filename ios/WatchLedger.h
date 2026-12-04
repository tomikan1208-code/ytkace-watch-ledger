#pragma once
#import <UIKit/UIKit.h>
NS_ASSUME_NONNULL_BEGIN
typedef id _Nullable (*WLCachedResponse)(NSString *videoID);
void WLActivate(id controller, NSString *videoID, id _Nullable videoInfo,
                id _Nullable playbackData, WLCachedResponse _Nullable cachedResponse);
void WLStart(void);
void WLConfigure(UIViewController *presenter);
void WLShowHistory(UIViewController *presenter);
NS_ASSUME_NONNULL_END
