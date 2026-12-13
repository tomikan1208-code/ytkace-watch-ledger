#import "WatchLedger.h"
#import "WatchMath.h"
#import "RetentionPolicy.h"
#import <Security/Security.h>
#import <objc/message.h>
#import <CommonCrypto/CommonDigest.h>
#import <QuartzCore/QuartzCore.h>

using namespace watchledger;
static NSString *const WLModeKey = @"WatchLedger.SyncMode";
static NSURLSessionDataTask *WLTask;
static BOOL WLManualDrain;
static NSString *const WLKey = @"net.watchledger.private-device";
static __weak id WLPlayer;
static NSString *WLVideo;
static NSString *WLTitle, *WLChannel;
static WLCachedResponse WLResponseCache;
static long long WLMetadataUntil, WLNextMetadata;
static NSString *WLEndpoint, *WLToken;
static NSMutableDictionary *WLCurrent;
static NSMutableArray *WLEvents;
static NSMutableDictionary *WLQueue, *WLArchive;
static NSMutableSet *WLReplicaMissing;
static NSString *const WLPauseKey = @"WatchLedger.Paused";
static Space WLFileBytes, WLFreeBytes = UINT64_MAX;
static long long WLCheckedFree, WLNextPrune, WLRetryWrite;
static int WLShownWarning, WLCloudLevel, WLShownCloud;
static NSURL *WLFile;
static BOOL WLReady, WLInFlight, WLSaved, WLStorageOK, WLWriteFailed;
static NSString *WLMessage;
static NSTimer *WLTimer;
static Sample WLLast;
static BOOL WLHasLast;
static NSString *WLState;
static NSInteger WLPauseEvent=-1;
static long long WLPauseDuration;
static long long WLLastSave, WLNextTry;
static int WLBackoff = 5;
static const NSUInteger WLMaxEvents = 550;
static BOOL WLPaused() { return [NSUserDefaults.standardUserDefaults boolForKey:WLPauseKey]; }
static NSInteger WLMode() {
    NSInteger n = [NSUserDefaults.standardUserDefaults integerForKey:WLModeKey];
    return n >= 0 && n <= 2 ? n : 0;
}
static NSString *WLModeText() {
    switch (WLMode()) {
        case 1: return @"モバイルデータでも自動送信";
        case 2: return @"手動送信のみ（非セルラー回線）";
        default: return @"Wi-Fiのみ自動送信";
    }
}
static long long WLNow() { return llround(CACurrentMediaTime()*1000); }

static BOOL WLMatches(NSString *s, NSString *format) {
    if (![s isKindOfClass:NSString.class]) return NO;
    return [s rangeOfString:format options:NSRegularExpressionSearch].location != NSNotFound;
}
static NSString *WLTokenFingerprint() {
    if (!WLToken.length) return @"";
    NSData *b = [WLToken dataUsingEncoding:NSUTF8StringEncoding];
    unsigned char out[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(b.bytes, (CC_LONG)b.length, out);
    return [[NSData dataWithBytes:out length:sizeof(out)] base64EncodedStringWithOptions:0];
}
static NSString *WLContentDigest(NSDictionary *session) {
    // Match the Worker's sorted keys and unescaped slashes, including optional Unicode text.
    NSData *bytes = [NSJSONSerialization dataWithJSONObject:session
        options:NSJSONWritingSortedKeys | NSJSONWritingWithoutEscapingSlashes error:nullptr];
    if (!bytes) return nil;
    unsigned char sum[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(bytes.bytes, (CC_LONG)bytes.length, sum);
    NSMutableString *hex = [NSMutableString stringWithCapacity:2 * sizeof(sum)];
    for (unsigned char b : sum) [hex appendFormat:@"%02x", (unsigned int)b];
    return hex;
}
static NSURL *WLURL(NSString *s) {
    NSURLComponents *p = [NSURLComponents componentsWithString:s ?: @""];
    if (![p.scheme.lowercaseString isEqualToString:@"https"] || p.host.length == 0 ||
        p.user || p.password || p.query || p.fragment ||
        !(p.path.length == 0 || [p.path isEqualToString:@"/"])) return nil;
    p.path = @"/api/v1/session";
    return p.URL;
}
static NSDictionary *WLKeyQuery() {
    return @{(__bridge id)kSecClass:(__bridge id)kSecClassGenericPassword,
             (__bridge id)kSecAttrService:WLKey,
             (__bridge id)kSecAttrAccount:@"device"};
}
static NSDictionary *WLReadPair() {
    NSMutableDictionary *q = [WLKeyQuery() mutableCopy];
    q[(__bridge id)kSecReturnData] = @YES;
    CFTypeRef obj = NULL;
    if (SecItemCopyMatching((__bridge CFDictionaryRef)q, &obj) != errSecSuccess) return nil;
    NSData *data = CFBridgingRelease(obj);
    id decoded = [NSJSONSerialization JSONObjectWithData:data options:0 error:nullptr];
    return [decoded isKindOfClass:NSDictionary.class] ? decoded : nil;
}
static BOOL WLWritePair(NSDictionary *pair) {
    NSDictionary *q = WLKeyQuery();
    if (!pair) {
        OSStatus r = SecItemDelete((__bridge CFDictionaryRef)q);
        return r == errSecSuccess || r == errSecItemNotFound;
    }
    NSData *data = [NSJSONSerialization dataWithJSONObject:pair options:0 error:nullptr];
    if (!data) return NO;
    NSDictionary *update = @{(__bridge id)kSecValueData:data};
    OSStatus r = SecItemUpdate((__bridge CFDictionaryRef)q, (__bridge CFDictionaryRef)update);
    if (r == errSecItemNotFound) {
        NSMutableDictionary *add = [q mutableCopy];
        [add addEntriesFromDictionary:update];
        add[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly;
        r = SecItemAdd((__bridge CFDictionaryRef)add, NULL);
    }
    return r == errSecSuccess;
}
static BOOL WLLoadFile() {
    if ([NSFileManager.defaultManager fileExistsAtPath:WLFile.path]) {
        NSData *data = [NSData dataWithContentsOfURL:WLFile];
        id decoded = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nullptr] : nil;
        if (![decoded isKindOfClass:NSDictionary.class]) {
            WLMessage = @"未送信ログが読み込めません";
            return NO;
        }
        NSDictionary *envelope = decoded;
        NSDictionary *pending = envelope[@"sessions"], *archive = envelope[@"archive"] ?: @{};
        if (![pending isKindOfClass:NSDictionary.class] || ![archive isKindOfClass:NSDictionary.class]) {
            WLMessage = @"端末のログ形式を読み込めません。上書きしていません";
            return NO;
        }
        [WLQueue addEntriesFromDictionary:pending];
        [WLArchive addEntriesFromDictionary:archive];
        WLFileBytes = data.length;
        if ((pending.count || archive.count) &&
            (![envelope[@"destination"] isEqual:WLEndpoint] ||
             ![envelope[@"binding"] isEqual:WLTokenFingerprint()])) {
            WLMessage = @"保存済みログと同期設定が一致しません。上書きは停止しました";
            return NO;
        }
    }
    return YES;
}
static void WLInit() {
    if (WLReady) return;
    WLReady = YES;
    NSDictionary *pair = WLReadPair();
    WLEndpoint = pair[@"endpoint"];
    WLToken = pair[@"token"];
    WLMessage = @"未送信";
    WLQueue = [NSMutableDictionary new];
    WLArchive = [NSMutableDictionary new];
    WLReplicaMissing = [NSMutableSet new];
    NSURL *base = [NSFileManager.defaultManager URLsForDirectory:NSApplicationSupportDirectory
                                                       inDomains:NSUserDomainMask].firstObject;
    NSURL *dir = [base URLByAppendingPathComponent:@"PrivateWatchLedger" isDirectory:YES];
    if (!dir || ![NSFileManager.defaultManager createDirectoryAtURL:dir
                withIntermediateDirectories:YES attributes:@{NSFileProtectionKey:NSFileProtectionCompleteUntilFirstUserAuthentication} error:nullptr]) {
        WLMessage = @"端末の保存領域を作れません";
        return;
    }
    if (![dir setResourceValue:@YES forKey:NSURLIsExcludedFromBackupKey error:nullptr]) {
        WLMessage = @"バックアップ除外を設定できません";
        return;
    }
    // Keep the old filename so upgrading preserves the pre-existing queue.
    WLFile = [dir URLByAppendingPathComponent:@"pending.json"];
    WLStorageOK = WLLoadFile();
}
static BOOL WLPersist() {
    if (!WLStorageOK) return NO;
    NSData *data = [NSJSONSerialization dataWithJSONObject:@{
        @"destination": WLEndpoint ?: @"", @"binding": WLTokenFingerprint(), @"sessions": WLQueue, @"archive": WLArchive} options:0 error:nullptr];
    if (![data writeToURL:WLFile options:NSDataWritingAtomic | NSDataWritingFileProtectionCompleteUntilFirstUserAuthentication error:nullptr]) {
        WLWriteFailed = YES;
        WLRetryWrite = WLNow() + 5000;
        WLMessage = @"端末に書き込めません。空き容量を確保してください";
        return NO;
    }
    WLFileBytes = data.length;
    if (WLWriteFailed) WLMessage = @"端末への保存を再開しました";
    WLWriteFailed = NO;
    return YES;
}

@interface WLNoRedirect : NSObject <NSURLSessionTaskDelegate>
@end
@implementation WLNoRedirect
- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
 willPerformHTTPRedirection:(NSHTTPURLResponse *)response newRequest:(NSURLRequest *)request
 completionHandler:(void (^)(NSURLRequest *))completion {
    (void)session; (void)task; (void)response; (void)request;
    completion(nil);
}
@end
static NSURLSession *WLNetwork() {
    static NSURLSession *session;
    if (!session) {
        NSURLSessionConfiguration *cfg = NSURLSessionConfiguration.ephemeralSessionConfiguration;
        cfg.HTTPShouldSetCookies = NO;
        cfg.HTTPCookieStorage = nil;
        cfg.URLCredentialStorage = nil;
        cfg.URLCache = nil;
        cfg.timeoutIntervalForRequest = 12;
        cfg.timeoutIntervalForResource = 20;
        session = [NSURLSession sessionWithConfiguration:cfg delegate:[WLNoRedirect new] delegateQueue:nil];
    }
    return session;
}
static Limits WLLimits() {
    NSUserDefaults *d = NSUserDefaults.standardUserDefaults;
    Limits l;
    if ([d objectForKey:@"WatchLedger.LimitSaved"]) l.saved = [d integerForKey:@"WatchLedger.LimitSaved"];
    if ([d objectForKey:@"WatchLedger.LimitPending"]) l.pending = [d integerForKey:@"WatchLedger.LimitPending"];
    if ([d objectForKey:@"WatchLedger.LimitMiB"]) l.bytes = (Space)[d integerForKey:@"WatchLedger.LimitMiB"] * MiB;
    if ([d objectForKey:@"WatchLedger.WarnPct"]) l.warnPct = [d integerForKey:@"WatchLedger.WarnPct"];
    if ([d objectForKey:@"WatchLedger.CriticalPct"]) l.criticalPct = [d integerForKey:@"WatchLedger.CriticalPct"];
    return sanitized(l);
}
static Pressure WLPressure() {
    long long now = WLNow();
    if (!WLCheckedFree || now - WLCheckedFree >= 5000) {
        WLCheckedFree = now;
        NSDictionary *fs = [NSFileManager.defaultManager attributesOfFileSystemForPath:WLFile.URLByDeletingLastPathComponent.path error:nullptr];
        NSNumber *available = fs[NSFileSystemFreeSize];
        if (available) WLFreeBytes = available.unsignedLongLongValue;
    }
    NSUInteger count = WLArchive.count;
    for (NSString *sid in WLQueue) if (!WLArchive[sid]) ++count;
    return pressure(count, WLQueue.count, WLFileBytes, WLFreeBytes, WLLimits());
}

static int WLWarning() {
    Pressure p = WLPressure();
    if (WLWriteFailed) return 5;
    if (p == Pressure::Stop) return 4;
    if (p == Pressure::Critical) return 3;
    if (p == Pressure::Warn) return 2;
    double cutoff = (NSDate.date.timeIntervalSince1970 - 24 * 3600) * 1000;
    for (NSDictionary *session in WLQueue.allValues)
        if ([session[@"started"] doubleValue] < cutoff) return 1;
    return 0;
}

static NSString *WLPressureReasonText() {
    NSUInteger count = WLArchive.count;
    for (NSString *sid in WLQueue) if (!WLArchive[sid]) ++count;
    Limits lim = WLLimits();
    unsigned reasons = pressureReasons(count, WLQueue.count, WLFileBytes, WLFreeBytes, lim);
    NSMutableArray *parts = [NSMutableArray array];
    if (reasons & ReasonSavedCount)
        [parts addObject:[NSString stringWithFormat:@"保存件数 %lu/%llu件", (unsigned long)count, (unsigned long long)lim.saved]];
    if (reasons & ReasonPendingCount)
        [parts addObject:[NSString stringWithFormat:@"未送信 %lu/%llu件", (unsigned long)WLQueue.count, (unsigned long long)lim.pending]];
    if (reasons & ReasonBytes)
        [parts addObject:[NSString stringWithFormat:@"ログ容量 %.1f/%llu MiB", (double)WLFileBytes / MiB, (unsigned long long)(lim.bytes / MiB)]];
    if (reasons & ReasonFreeSpace)
        [parts addObject:[NSString stringWithFormat:@"iPhone空き %.0f MiB", (double)WLFreeBytes / MiB]];
    return parts.count ? [parts componentsJoinedByString:@"・"] : @"";
}
static NSString *WLWarningText(int severity) {
    NSString *reason = WLPressureReasonText();
    NSString *suffix = reason.length ? [NSString stringWithFormat:@"（%@）", reason] : @"";
    switch (severity) {
        case 5: return @"iPhoneに書き込めないため、記録を停止しています。アプリを閉じる前に空き容量を確保し、設定から状態を確認してください。";
        case 4: return [@"保存上限に達し、新しい記録を一時停止しています。" stringByAppendingString:suffix];
        case 3: return [@"保存上限が間近です。" stringByAppendingString:suffix];
        case 2: return [@"保存上限に近づいています。" stringByAppendingString:suffix];
        case 1: return @"24時間以上同期できていない記録があります。iPhoneに保持しています。";
        default: return @"";
    }
}

static void WLWarnIfNeeded() {
    int severity = WLWarning();
    if (severity < WLShownWarning) WLShownWarning = severity;
    if (WLCloudLevel < WLShownCloud) WLShownCloud = WLCloudLevel;
    BOOL showLocal = severity > WLShownWarning;
    BOOL showCloud = WLCloudLevel > WLShownCloud;
    if ((!showLocal && !showCloud) || UIApplication.sharedApplication.applicationState != UIApplicationStateActive) return;
    NSString *text = showLocal ? WLWarningText(severity) :
        WLCloudLevel==3 ? @"クラウドが満杯です。新しいログはiPhoneに保持しています。PCへバックアップしてください。" :
        WLCloudLevel==2 ? @"クラウドの保存枠が95%を超えました。PCへバックアップするか、クラウドの空き容量を確認してください。" :
        @"クラウドの保存枠が80%を超えました。設定から同期状況を確認できます。";
    for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
        if (scene.activationState != UISceneActivationStateForegroundActive ||
            ![scene isKindOfClass:UIWindowScene.class]) continue;
        for (UIWindow *win in ((UIWindowScene *)scene).windows) {
            UIViewController *vc = win.rootViewController;
            if (!win.isKeyWindow || !vc || vc.presentedViewController) continue;
            UIAlertController *alert = [UIAlertController alertControllerWithTitle:@"視聴ログの保存"
                 message:text preferredStyle:UIAlertControllerStyleAlert];
            [alert addAction:[UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleCancel handler:nil]];
            if (showLocal) WLShownWarning = severity;
            else WLShownCloud = WLCloudLevel;
            [vc presentViewController:alert animated:YES completion:nil];
            return;
        }
    }
}

static void WLPrune() {
    if (!WLStorageOK || WLPaused() || !WLToken.length || WLInFlight || WLNow()<WLNextPrune ||
        (WLMode()==2 && !WLManualDrain) || WLPressure()<Pressure::Critical) return;
    NSString *sid = nil;
    for (NSString *key in WLArchive) {
        if (WLQueue[key] || [key isEqual:WLCurrent[@"id"]] || [WLReplicaMissing containsObject:key]) continue;
        if (!sid || [WLArchive[key][@"started"] compare:WLArchive[sid][@"started"]]==NSOrderedAscending)
            sid = key;
    }
    if (!sid) {
        [WLReplicaMissing removeAllObjects];
        WLNextPrune = WLNow()+60000;
        return;
    }
    NSDictionary *payload = WLArchive[sid];
    NSURLComponents *parts = [NSURLComponents componentsWithURL:WLURL(WLEndpoint) resolvingAgainstBaseURL:NO];
    parts.path = @"/api/v1/replica";
    parts.queryItems = @[[NSURLQueryItem queryItemWithName:@"id" value:sid],
        [NSURLQueryItem queryItemWithName:@"revision" value:[payload[@"revision"] stringValue]]];
    if (!parts.URL) return;
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:parts.URL];
    request.allowsCellularAccess = WLMode()==1;
    request.cachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
    [request setValue:@"no-cache" forHTTPHeaderField:@"Cache-Control"];
    NSString *digest = WLContentDigest(payload);
    if (!digest) { WLNextPrune = WLNow()+60000; return; }
    [request setValue:digest forHTTPHeaderField:@"X-WatchLedger-Digest"];
    [request setValue:payload[@"video"] forHTTPHeaderField:@"X-WatchLedger-Video"];
    [request setValue:[payload[@"started"] stringValue] forHTTPHeaderField:@"X-WatchLedger-Started"];

    [request setValue:[@"Bearer " stringByAppendingString:WLToken] forHTTPHeaderField:@"Authorization"];
    NSString *sentEndpoint = WLEndpoint, *sentToken = WLToken;
    NSInteger sentMode = WLMode();
    WLInFlight = YES;
    WLTask = [WLNetwork() dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *res, NSError *error) {
        (void)data;
        dispatch_async(dispatch_get_main_queue(), ^{
            WLInFlight = NO; WLTask = nil;
            if (WLPaused() || sentMode!=WLMode() ||
                ![WLEndpoint isEqualToString:sentEndpoint] || ![WLToken isEqualToString:sentToken]) return;
            NSHTTPURLResponse *http = !error && [res isKindOfClass:NSHTTPURLResponse.class] ?
                (NSHTTPURLResponse *)res : nil;
            NSInteger status = http.statusCode;
            BOOL verified = [[http valueForHTTPHeaderField:@"X-WatchLedger-Replica"] isEqual:@"verified"];
            if (canPrune((int)status, verified, WLArchive[sid]==payload,
                         WLQueue[sid]!=nil || [sid isEqual:WLCurrent[@"id"]], WLPressure())) {
                [WLArchive removeObjectForKey:sid];
                if (!WLPersist()) { WLArchive[sid]=payload; WLNextPrune=WLNow()+60000; }
                else { WLCheckedFree=0; WLNextPrune=WLNow()+2000; }
            } else if (status==404) {
                [WLReplicaMissing addObject:sid];
                WLNextPrune=WLNow()+2000;
            } else {
                WLNextPrune=WLNow()+60000;
            }
        });
    }];
    [WLTask resume];
}

static void WLAcknowledge(NSString *sid, NSDictionary *payload) {
    if (![WLQueue[sid][@"revision"] isEqual:payload[@"revision"]]) return;
    NSDictionary *previous = WLArchive[sid];
    WLArchive[sid] = payload;
    [WLQueue removeObjectForKey:sid];
    if (!WLPersist()) {
        WLQueue[sid] = payload;
        if (previous) WLArchive[sid] = previous;
        else [WLArchive removeObjectForKey:sid];
        WLNextTry = WLNow()+5000;
    } else [WLReplicaMissing removeObject:sid];
}

static void WLSync() {
    if (WLPaused() || (WLMode()==2 && !WLManualDrain)) return;
    if (!WLStorageOK || WLInFlight || !WLToken.length) return;
    if (WLWriteFailed || WLNow()<WLNextTry) { WLPrune(); return; }
    if (!WLQueue.count) {
        WLPrune();
        // Manual mode only authorizes explicit upload, not background checks.
        WLManualDrain=NO; return;
    }
    NSURL *url = WLURL(WLEndpoint);
    if (!url) return;
    NSString *sid;
    // Oldest first, to avoid indefinitely starving an older offline session.
    for (NSString *key in WLQueue) {
        if (!sid || [WLQueue[key][@"started"] compare:WLQueue[sid][@"started"]] == NSOrderedAscending)
            sid = key;
    }
    NSDictionary *payload = WLQueue[sid];
    NSData *body = [NSJSONSerialization dataWithJSONObject:payload options:0 error:nullptr];
    if (!body) return;
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url];
    request.HTTPMethod = @"POST";
    request.allowsCellularAccess = WLMode()==1;
    [request setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    [request setValue:[@"Bearer " stringByAppendingString:WLToken] forHTTPHeaderField:@"Authorization"];
    request.HTTPBody = body;
    WLInFlight = YES;
    NSString *sentEndpoint = WLEndpoint, *sentToken = WLToken;
    WLTask = [WLNetwork() dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *res, NSError *error) {
        (void)data;
        dispatch_async(dispatch_get_main_queue(), ^{
            WLInFlight = NO; WLTask = nil;
            if (error.code==NSURLErrorCancelled && [error.domain isEqual:NSURLErrorDomain]) return;
            if (![WLEndpoint isEqualToString:sentEndpoint] || ![WLToken isEqualToString:sentToken]) return;
            NSInteger status = [res isKindOfClass:NSHTTPURLResponse.class] ? ((NSHTTPURLResponse *)res).statusCode : 0;
            if (!error && status == 204) {
                WLMessage = @"最終送信成功";
                NSHTTPURLResponse *http = (NSHTTPURLResponse *)res;
                long long used = [http valueForHTTPHeaderField:@"X-WatchLedger-D1-Used"].longLongValue;
                long long limit = [http valueForHTTPHeaderField:@"X-WatchLedger-D1-Limit"].longLongValue;
                if (limit>0 && used>=0) {
                    double percent = 100.0 * used / limit;
                    WLCloudLevel = percent>=95 ? 2 : percent>=80 ? 1 : 0;
                    WLMessage = [NSString stringWithFormat:@"最終送信成功 / クラウド容量 %.1f%%",percent];
                }
                WLBackoff = 5; WLNextTry = 0;
                WLAcknowledge(sid,payload);
            } else {
                WLManualDrain = NO;
                if (status==507) { WLCloudLevel = 3; WLMessage = @"クラウドの容量上限。未送信ログはiPhoneに保持中"; }
                else if (status==429) WLMessage = @"クラウドの日次上限。未送信ログはiPhoneに保持中";
                else if (status==409) WLMessage = @"同じ記録に異なる内容があります。端末のコピーは保持しています";
                else if (status==401 || status==403) WLMessage = @"認証エラー。未送信ログはiPhoneに保持中";
                else if (status) WLMessage = [NSString stringWithFormat:@"同期エラー HTTP %ld。端末に保持中", (long)status];
                else if (request.allowsCellularAccess) WLMessage = @"オフライン／接続エラー。端末に保持中";
                else WLMessage = @"Wi-Fi待機または接続エラー。端末に保持中";
                WLNextTry = WLNow() + (status==507 ? 21600 : status==429 ? 3600 : WLBackoff)*1000LL;
                WLBackoff = MIN(300, WLBackoff*2);
            }
        });
    }];
    [WLTask resume];
}
static double WLNumber(id obj, NSString *name) {
    SEL key = NSSelectorFromString(name);
    if (![obj respondsToSelector:key]) return NAN;
    const char *type = [obj methodSignatureForSelector:key].methodReturnType;
    if (!type) return NAN;
    switch (*type) {
        case 'd': return ((double(*)(id,SEL))objc_msgSend)(obj,key);
        case 'f': return ((float(*)(id,SEL))objc_msgSend)(obj,key);
        case 'B': return ((BOOL(*)(id,SEL))objc_msgSend)(obj,key);
        case 'c': return ((signed char(*)(id,SEL))objc_msgSend)(obj,key);
        case 'i': return ((int(*)(id,SEL))objc_msgSend)(obj,key);
        case 'q': return (double)((long long(*)(id,SEL))objc_msgSend)(obj,key);
        case '@': {
            id value = ((id(*)(id,SEL))objc_msgSend)(obj,key);
            return [value isKindOfClass:NSNumber.class] ? [value doubleValue] : NAN;
        }
        default: return NAN;
    }
}
static id WLObject(id obj, NSString *name) {
    SEL key = NSSelectorFromString(name);
    if (![obj respondsToSelector:key]) return nil;
    const char *type = [obj methodSignatureForSelector:key].methodReturnType;
    return type && *type == '@' ? ((id(*)(id,SEL))objc_msgSend)(obj,key) : nil;
}
static id WLMetadataValue(id obj, NSString *key) {
    if ([obj isKindOfClass:NSDictionary.class]) return ((NSDictionary *)obj)[key];
    @try {
        return WLObject(obj,key);
    } @catch (__unused NSException *e) {
        return nil;
    }
}
static NSString *WLMetadataText(id value) {
    if (![value isKindOfClass:NSString.class]) return nil;
    NSString *raw = value;
    // Cut at most 200 Unicode scalars, not UTF-16 units, so emoji survive intact.
    NSMutableString *clean = [NSMutableString new];
    NSCharacterSet *spacing = NSCharacterSet.whitespaceAndNewlineCharacterSet;
    NSUInteger start = 0;
    // Bound even all-whitespace/untrusted model fields and never retain their object.
    NSUInteger bound = MIN(raw.length, 2048);
    while (start < bound && [spacing characterIsMember:[raw characterAtIndex:start]]) ++start;
    for (NSUInteger i=start, scalars=0; i<bound && scalars<200; ++i) {
        unichar first = [raw characterAtIndex:i];
        if (first >= 0xD800 && first <= 0xDBFF) {
            if (i+1 >= bound) break;
            unichar last = [raw characterAtIndex:i+1];
            if (last < 0xDC00 || last > 0xDFFF) continue;
            [clean appendString:[raw substringWithRange:NSMakeRange(i,2)]];
            ++i;
        } else if (first >= 0xDC00 && first <= 0xDFFF) {
            continue;
        } else if (first < 0x20 || (first >= 0x7F && first <= 0x9F) ||
                   first == 0x2028 || first == 0x2029 || first == 0xFEFF) {
            [clean appendString:@" "];
        } else {
            [clean appendString:[raw substringWithRange:NSMakeRange(i,1)]];
        }
        ++scalars;
    }
    NSString *trimmed = [clean stringByTrimmingCharactersInSet:spacing];
    return trimmed.length ? trimmed : nil;
}
static NSString *WLMetadataFirstText(id node, NSArray<NSString *> *keys) {
    for (NSString *key in keys) {
        NSString *value = WLMetadataText(WLMetadataValue(node,key));
        if (value.length) return value;
    }
    return nil;
}
static BOOL WLMetadataMatchesVideo(id node, NSString *video) {
    BOOL matched = NO;
    // Accept metadata only from the same node as an exact video ID. A wrapper,
    // player, or mutable cache may still hold a different video after a switch.
    for (NSString *key in @[@"videoID",@"videoId"]) {
        id value = WLMetadataValue(node,key);
        if (![value isKindOfClass:NSString.class] || ![value length]) continue;
        if (![value isEqualToString:video]) return NO;
        matched = YES;
    }
    return matched;
}
static void WLMetadataSearch(id node, NSString *video, NSMutableDictionary *found,
                             NSHashTable *visited, NSUInteger depth) {
    if (!node || depth>4 || visited.count>=32 || (found[@"title"] && found[@"channel"]) ||
        [visited containsObject:node] || [node isKindOfClass:NSString.class]) return;
    [visited addObject:node];
    // Prefer the model's videoDetails over optional labels on broader nodes.
    WLMetadataSearch(WLMetadataValue(node,@"videoDetails"),video,found,visited,depth+1);
    if ((!found[@"title"] || !found[@"channel"]) && WLMetadataMatchesVideo(node,video)) {
        if (!found[@"title"]) {
            NSString *value=WLMetadataFirstText(node,@[@"title",@"videoTitle",@"headline"]);
            if (value) found[@"title"]=value;
        }
        if (!found[@"channel"]) {
            NSString *value=WLMetadataFirstText(node,@[@"author",@"channelTitle",@"ownerChannelName"]);
            if (value) found[@"channel"]=value;
        }
    }
    for (NSString *key in @[@"contentPlayerResponse",@"playerResponse",@"playerData",
                            @"playerResponseData",@"activeVideo"]) {
        if (found[@"title"] && found[@"channel"]) break;
        WLMetadataSearch(WLMetadataValue(node,key),video,found,visited,depth+1);
    }
}
static void WLApplyMetadata() {
    if (!WLCurrent || ![WLCurrent[@"video"] isEqual:WLVideo]) return;
    if (WLTitle && !WLCurrent[@"title"]) { WLCurrent[@"title"]=WLTitle; WLSaved=NO; }
    if (WLChannel && !WLCurrent[@"channel"]) { WLCurrent[@"channel"]=WLChannel; WLSaved=NO; }
}
static void WLFindMetadata(id player, id videoInfo, id playbackData) {
    if ((WLTitle && WLChannel) || !WLVideo.length) return;
    NSMutableDictionary *found = [NSMutableDictionary new];
    if (WLTitle) found[@"title"]=WLTitle;
    if (WLChannel) found[@"channel"]=WLChannel;
    NSHashTable *visited = [NSHashTable hashTableWithOptions:NSPointerFunctionsObjectPointerPersonality];
    WLMetadataSearch(videoInfo,WLVideo,found,visited,0);
    WLMetadataSearch(playbackData,WLVideo,found,visited,0);
    if (WLResponseCache && (!found[@"title"] || !found[@"channel"])) {
        // This callback only reads YTKACE's existing in-memory playback cache.
        WLMetadataSearch(WLResponseCache(WLVideo),WLVideo,found,visited,0);
    }
    WLMetadataSearch(player,WLVideo,found,visited,0);
    WLTitle = found[@"title"]; WLChannel = found[@"channel"];
    WLApplyMetadata();
}
static int WLRate(id obj, int depth) {
    if (!obj || depth>2) return 0;
    for (NSString *key in @[@"playbackRate",@"currentPlaybackRate",@"rate"]) {
        double n = WLNumber(obj,key);
        if (isfinite(n) && n>=0.0625 && n<=16.0) return (int)llround(n*1000);
    }
    for (NSString *key in @[@"eventsDelegate",@"playbackController",@"playerController",@"player"]) {
        id child = WLObject(obj,key);
        int rate = child!=obj ? WLRate(child,depth+1) : 0;
        if (rate) return rate;
    }
    return 0;
}
static long long WLPosition(id player) {
    double t = WLNumber(player,@"currentVideoMediaTime");
    return isfinite(t) && t>=0 && t<=604800 ? llround(t*1000) : -1;
}
static void WLEvent(NSString *kind,long long a,long long b,int rate,long long wall) {
    if (WLEvents.count >= WLMaxEvents && ![kind isEqualToString:@"end"]) return;
    NSArray *previous = WLEvents.lastObject;
    if ([kind isEqualToString:@"watch"] && [previous[0] isEqual:@"watch"] &&
        [previous[2] longLongValue]==a && [previous[3] intValue]==rate)
        WLEvents[WLEvents.count-1] = @[kind,previous[1],@(b),@(rate),@([previous[4] longLongValue]+wall)];
    else
        [WLEvents addObject:@[kind,@(a),@(b),@(rate),@(wall)]];
    WLSaved = NO;
}
static void WLSyncPause() {
    if (WLPauseEvent>=0 && (NSUInteger)WLPauseEvent<WLEvents.count && WLPauseDuration>0) {
        NSArray *e=WLEvents[WLPauseEvent];
        if ([e[0] isEqual:@"pause"] && [e[4] longLongValue]!=WLPauseDuration) {
            WLEvents[WLPauseEvent]=@[e[0],e[1],e[2],e[3],@(WLPauseDuration)];
            WLSaved=NO;
        }
    }
}
static void WLFinishPause() {
    WLSyncPause();
    WLPauseEvent=-1; WLPauseDuration=0;
}
static void WLStartPause(long long pos) {
    NSUInteger index=WLEvents.count;
    WLEvent(@"pause",pos,pos,0,0);
    if (WLEvents.count>index) { WLPauseEvent=(NSInteger)index; WLPauseDuration=0; }
}
static void WLMarkObservationGap() {
    WLFinishPause();
    if (WLCurrent && WLHasLast && WLEvents.count && ![WLEvents.lastObject[0] isEqual:@"unknown"]) {
        WLEvent(@"unknown",WLLast.pos,WLLast.pos,0,0);
    }
    WLHasLast=NO; WLState=nil;
}
static void WLCheckpoint() {
    if (!WLCurrent) return;
    WLSyncPause();
    if (WLSaved) return;
    WLLastSave = WLNow();
    WLCurrent[@"revision"] = @([WLCurrent[@"revision"] longLongValue]+1);
    WLCurrent[@"events"] = [WLEvents copy];
    WLQueue[WLCurrent[@"id"]] = [WLCurrent copy];
    WLSaved = WLPersist();
}
static void WLClose() {
    if (WLCurrent) {
        WLFinishPause();
        long long p = WLHasLast ? WLLast.pos : [WLEvents.lastObject[2] longLongValue];
        WLEvent(@"end",p,p,0,0);
        WLCheckpoint();
    }
    WLCurrent = nil; WLEvents = nil; WLHasLast = NO; WLState = nil; WLPauseEvent = -1; WLPauseDuration = 0;
}
// Read the active player's own containment, not the selected tab or video metadata.
static NSString *WLPlaybackSurface(id player) {
    if (![player isKindOfClass:UIViewController.class]) return nil;
    UIViewController *controller = player;
    if (!controller.viewIfLoaded.window) return nil;
    static NSSet<NSString *> *shorts;
    static NSSet<NSString *> *regular;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        shorts = [NSSet setWithArray:@[@"YTAppReelWatchRootViewController",
            @"YTReelWatchRootViewController", @"YTReelContainerViewController",
            @"YTReelPlaybackViewController", @"YTReelPlayerViewController",
            @"YTShortsPlayerViewController"]];
        regular = [NSSet setWithArray:@[@"YTWatchViewController", @"YTWatchLayerViewController",
            @"YTWatchFloatingMiniplayerViewController"]];
    });
    BOOL foundRegular = NO;
    for (NSUInteger depth=0; controller && depth<12; ++depth, controller=controller.parentViewController) {
        NSString *name = NSStringFromClass(controller.class);
        if ([shorts containsObject:name] ||
            ([name hasPrefix:@"YT"] && ([name containsString:@"Reel"] ||
             [name containsString:@"Shorts"]))) return @"shorts";
        if ([regular containsObject:name]) foundRegular = YES;
    }
    return foundRegular && !controller ? @"regular" : nil;
}
static void WLBegin(NSString *video, long long pos, NSString *surface) {
    if (!WLStorageOK || !WLToken.length || WLPaused() || WLWriteFailed || WLPressure()==Pressure::Stop) return;
    WLCurrent = [@{@"id":NSUUID.UUID.UUIDString.lowercaseString, @"video":video,
                  @"started":@(llround(NSDate.date.timeIntervalSince1970*1000)), @"revision":@0} mutableCopy];
    if (surface) WLCurrent[@"surface"] = surface;
    WLApplyMetadata();
    WLEvents = [NSMutableArray new];
    WLPauseEvent = -1; WLPauseDuration = 0;
    WLEvent(@"open",pos,pos,0,0);
    WLCheckpoint();
}
// Shorts swipe transitions may not fire the activation hook, which would
// attribute the new Short's playback to the previous video. Poll the
// player's current video ID each tick and switch sessions on change.
static NSString *WLPolledVideoID(id obj, int depth) {
    if (!obj || depth > 2) return nil;
    for (NSString *key in @[@"videoID", @"videoId", @"currentVideoID", @"currentVideoId"]) {
        id value = WLObject(obj, key);
        if ([value isKindOfClass:NSString.class] &&
            WLMatches(value, @"\\A[A-Za-z0-9_-]{11}\\z")) return value;
    }
    for (NSString *key in @[@"playbackController", @"playerController", @"player",
                            @"activeVideo", @"currentVideo", @"videoDetails",
                            @"eventsDelegate"]) {
        NSString *found = WLPolledVideoID(WLObject(obj, key), depth + 1);
        if (found) return found;
    }
    return nil;
}
static void WLTick() {
    if (!WLToken.length || !WLStorageOK || WLPaused()) return;
    if (WLWriteFailed && WLNow()>=WLRetryWrite) WLPersist();
    WLWarnIfNeeded();
    if (WLWriteFailed || WLPressure()==Pressure::Stop) {
        if (WLCurrent) WLClose();
        WLSync();
        return;
    }
    id player = WLPlayer;
    if (!player && WLCurrent) WLClose();
    if (player && WLVideo.length) {
        long long pos = WLPosition(player), now = WLNow();
        double ad = WLNumber(player,@"isPlayingAd");
        if (ad==1 || pos<0) {
            WLMarkObservationGap();
        } else {
            if ((!WLTitle || !WLChannel) && now >= WLNextMetadata && now <= WLMetadataUntil) {
                WLNextMetadata = now+1000;
                WLFindMetadata(player,nil,nil);
            }
            // Confirm over 2 ticks so a preloaded next Short cannot steal
            // the session before it is actually shown.
            static NSString *candidate; static int candidateTicks;
            NSString *polled = WLPolledVideoID(player, 0);
            if (polled && ![polled isEqualToString:WLVideo]) {
                if ([polled isEqualToString:candidate]) ++candidateTicks;
                else { candidate = [polled copy]; candidateTicks = 1; }
                if (candidateTicks >= 2) {
                    WLClose();
                    WLVideo = [polled copy];
                    WLTitle = nil; WLChannel = nil;
                    WLNextMetadata = now + 1000; WLMetadataUntil = WLNextMetadata + 14000;
                    candidate = nil; candidateTicks = 0;
                }
            } else { candidate = nil; candidateTicks = 0; }
            NSString *surface = WLPlaybackSurface(player);
            NSString *priorSurface = WLCurrent[@"surface"];
            if (surface && priorSurface && ![priorSurface isEqualToString:surface]) {
                WLClose();
            }
            if (!WLCurrent) WLBegin(WLVideo,pos,surface);
            // The view may not have been attached at activation. Resolve once known.
            if (WLCurrent && surface && !WLCurrent[@"surface"]) {
                WLCurrent[@"surface"] = surface;
                WLSaved = NO;
            }
            if (WLCurrent) {
                double nativeState = WLNumber(player,@"playerState");
                double paused = WLNumber(player,@"isPaused");
                NSString *state = nativeState==3 ? @"play" : paused==1 ? @"pause" : @"unknown";
                Sample cur = {now,pos,WLRate(player,0),nativeState==3};
                const BOOL isPause=[state isEqualToString:@"pause"];
                const BOOL wasPause=[WLState isEqualToString:@"pause"];
                if (WLHasLast && now-WLLast.t>1100) WLMarkObservationGap();
                Interval i=WLHasLast ? classify(WLLast,cur) : Interval{Nothing,0};
                if (WLPauseEvent>=0) {
                    // A transient "unknown" (isPaused unreadable) while the
                    // position is frozen must not end/fragment the pause:
                    // keep accumulating observed time until playback/seek.
                    const BOOL frozenUnknown=!cur.playing && !isPause && WLHasLast &&
                        llabs(pos-WLLast.pos)<=250;
                    if (WLHasLast && (isPause || cur.playing || frozenUnknown)) {
                        long long step=measuredPauseStep(WLLast,cur,wasPause||frozenUnknown);
                        long long next=std::min(86400000LL,WLPauseDuration+step);
                        if (next!=WLPauseDuration) { WLPauseDuration=next; WLSaved=NO; }
                    }
                    if ((cur.playing || i.kind==Seek) && !frozenUnknown) WLFinishPause();
                    else if (!isPause && !frozenUnknown) WLFinishPause();
                }
                if (i.kind == Watch) WLEvent(@"watch",WLLast.pos,pos,cur.rate,i.wall);
                else if (i.kind == Seek) WLEvent(@"seek",WLLast.pos,pos,0,0);
                if (isPause && WLPauseEvent<0) WLStartPause(pos);
                else if (!isPause && ![state isEqualToString:WLState]) WLEvent(state,pos,pos,0,0);
                WLLast = cur; WLHasLast=YES; WLState=state;
                if (WLEvents.count >= WLMaxEvents) WLClose();
                else if (!WLSaved && now-WLLastSave>=15000) WLCheckpoint();
            }
        }
    }
    WLSync();
}
static void WLStartTimer() {
    if (WLTimer || !WLToken.length) return;
    WLTimer = [NSTimer timerWithTimeInterval:0.25 repeats:YES block:^(NSTimer *timer) {
        (void)timer;
        WLTick();
    }];
    [NSRunLoop.mainRunLoop addTimer:WLTimer forMode:NSRunLoopCommonModes];
    static BOOL observing;
    if (!observing) {
        observing=YES;
        [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationWillResignActiveNotification
            object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *n) {
                (void)n;
                if (!WLToken.length) return;
                WLCheckpoint();
            }];
        [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationDidEnterBackgroundNotification
            object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *n) {
                (void)n;
                if (!WLToken.length) return;
                WLMarkObservationGap(); WLCheckpoint();
                UIApplication *app = UIApplication.sharedApplication;
                __block UIBackgroundTaskIdentifier task = UIBackgroundTaskInvalid;
                void (^finish)(void) = ^{
                    if (task != UIBackgroundTaskInvalid) {
                        [app endBackgroundTask:task];
                        task = UIBackgroundTaskInvalid;
                    }
                };
                task = [app beginBackgroundTaskWithExpirationHandler:finish];
                WLSync();
                dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 20*NSEC_PER_SEC), dispatch_get_main_queue(), finish);
            }];
        [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationWillTerminateNotification
            object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *n) {
                (void)n;
                if (!WLToken.length) return;
                WLClose();
            }];
        [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationDidBecomeActiveNotification
            object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *n) { (void)n; WLTick(); }];
    }
}
void WLStart(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        WLInit(); WLStartTimer(); WLSync();
    });
}
void WLActivate(id player, NSString *video, id videoInfo, id playbackData, WLCachedResponse cachedResponse) {
    if (!NSThread.isMainThread) {
        dispatch_async(dispatch_get_main_queue(), ^{ WLActivate(player,video,videoInfo,playbackData,cachedResponse); });
        return;
    }
    WLInit();
    if (!WLToken.length) return;
    // Ads may trigger their own activation. Do not replace the content session with one.
    if (WLNumber(player,@"isPlayingAd")==1) { WLMarkObservationGap(); return; }
    if (!WLMatches(video,@"\\A[A-Za-z0-9_-]{11}\\z")) return;
    WLStartTimer();
    WLResponseCache=cachedResponse;
    if (player==WLPlayer && [video isEqualToString:WLVideo]) {
        WLFindMetadata(player,videoInfo,playbackData);
        return;
    }
    WLClose();
    WLPlayer=player; WLVideo=[video copy];
    WLTitle=nil; WLChannel=nil;
    WLNextMetadata=WLNow()+1000; WLMetadataUntil=WLNextMetadata+14000;
    WLFindMetadata(player,videoInfo,playbackData);
    WLBegin(video,MAX(0,WLPosition(player)),WLPlaybackSurface(player));
    WLSync();
}

static void WLAlert(UIViewController *vc, NSString *msg) {
    UIAlertController *d = [UIAlertController alertControllerWithTitle:@"視聴ログ" message:msg preferredStyle:UIAlertControllerStyleAlert];
    [d addAction:[UIAlertAction actionWithTitle:@"OK" style:UIAlertActionStyleCancel handler:nil]];
    dispatch_async(dispatch_get_main_queue(), ^{ [vc presentViewController:d animated:YES completion:nil]; });
}
static void WLShowMode(UIViewController *vc) {
    dispatch_async(dispatch_get_main_queue(), ^{
        UIAlertController *sheet = [UIAlertController alertControllerWithTitle:@"送信する回線"
            message:@"どの設定でも、動画を見た記録は先にiPhoneに残ります。"
            preferredStyle:UIAlertControllerStyleAlert];
        NSArray *modes = @[@"Wi-Fiのみ自動送信",@"モバイルデータでも自動送信",@"手動送信のみ"];
        for (NSInteger i=0;i<(NSInteger)modes.count;i++) {
            [sheet addAction:[UIAlertAction actionWithTitle:modes[i] style:UIAlertActionStyleDefault handler:^(__unused UIAlertAction *action) {
                [NSUserDefaults.standardUserDefaults setInteger:i forKey:WLModeKey];
                WLManualDrain=NO; WLNextTry=0;
                [WLTask cancel];
                WLMessage=@"送信設定を変更しました";
            }]];
        }
        [sheet addAction:[UIAlertAction actionWithTitle:@"キャンセル" style:UIAlertActionStyleCancel handler:nil]];
        [vc presentViewController:sheet animated:YES completion:nil];
    });
}
static void WLSharePending(UIViewController *vc) {
    if (WLStorageOK) WLCheckpoint();
    NSMutableDictionary *all = [WLArchive mutableCopy];
    [all addEntriesFromDictionary:WLQueue];
    if (!all.count) { WLAlert(vc,@"端末に書き出せるログはありません。"); return; }
    NSData *data = [NSJSONSerialization dataWithJSONObject:@{@"version":@1,@"sessions":all.allValues} options:0 error:nullptr];
    NSURL *dir = [NSURL fileURLWithPath:NSTemporaryDirectory() isDirectory:YES];
    NSURL *file = [dir URLByAppendingPathComponent:[NSString stringWithFormat:@"WatchLedger-local-%@.json",NSUUID.UUID.UUIDString]];
    if (![data writeToURL:file options:NSDataWritingAtomic | NSDataWritingFileProtectionCompleteUntilFirstUserAuthentication error:nullptr]) {
        WLAlert(vc,@"書き出しに失敗しました。空き容量を確認してください。"); return;
    }
    dispatch_async(dispatch_get_main_queue(), ^{
        UIActivityViewController *share = [[UIActivityViewController alloc] initWithActivityItems:@[file] applicationActivities:nil];
        share.popoverPresentationController.sourceView = vc.view;
        share.popoverPresentationController.sourceRect = CGRectMake(CGRectGetMidX(vc.view.bounds),CGRectGetMidY(vc.view.bounds),1,1);
        share.completionWithItemsHandler = ^(__unused UIActivityType type, __unused BOOL completed,
            __unused NSArray *items, __unused NSError *error) {
            [NSFileManager.defaultManager removeItemAtURL:file error:nullptr];
        };
        [vc presentViewController:share animated:YES completion:nil];
    });
}
// Manual date-range deletion. Only archive (already sent) sessions in range
// are candidates; each is re-verified against the cloud replica endpoint
// and removed only when the cloud confirms it holds the same/newer copy.
// Pending (unsent) and currently-recording sessions are never touched.
static NSDate *WLParseDay(NSString *text) {
    NSDateFormatter *f = [NSDateFormatter new];
    f.locale = [NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];
    f.timeZone = NSTimeZone.localTimeZone;
    f.dateFormat = @"yyyy-MM-dd";
    return [f dateFromString:[text stringByTrimmingCharactersInSet:
        NSCharacterSet.whitespaceAndNewlineCharacterSet]];
}
static void WLDeleteVerified(UIViewController *vc, NSMutableArray *ids,
                             long long fromMs, long long toMs,
                             NSUInteger deleted, NSUInteger skipped) {
    if (!ids.count) {
        WLAlert(vc, [NSString stringWithFormat:
            @"削除完了：%lu件を端末から削除しました。%lu件はクラウドで確認できなかったため残しています。",
            (unsigned long)deleted, (unsigned long)skipped]);
        return;
    }
    NSString *sid = ids.firstObject;
    [ids removeObjectAtIndex:0];
    NSDictionary *payload = WLArchive[sid];
    BOOL pendingOrActive = WLQueue[sid] != nil || [sid isEqual:WLCurrent[@"id"]];
    BOOL inRange = payload && inDeleteRange([payload[@"started"] longLongValue], fromMs, toMs);
    if (!payload || pendingOrActive || !inRange) {
        WLDeleteVerified(vc, ids, fromMs, toMs, deleted, skipped + 1);
        return;
    }
    NSURLComponents *parts = [NSURLComponents componentsWithURL:WLURL(WLEndpoint) resolvingAgainstBaseURL:NO];
    parts.path = @"/api/v1/replica";
    parts.queryItems = @[[NSURLQueryItem queryItemWithName:@"id" value:sid],
        [NSURLQueryItem queryItemWithName:@"revision" value:[payload[@"revision"] stringValue]]];
    if (!parts.URL) { WLDeleteVerified(vc, ids, fromMs, toMs, deleted, skipped + 1); return; }
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:parts.URL];
    request.cachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
    [request setValue:@"no-cache" forHTTPHeaderField:@"Cache-Control"];
    [request setValue:[@"Bearer " stringByAppendingString:WLToken] forHTTPHeaderField:@"Authorization"];
    NSString *sentEndpoint = WLEndpoint, *sentToken = WLToken;
    [[WLNetwork() dataTaskWithRequest:request completionHandler:^(NSData *data, NSURLResponse *res, NSError *error) {
        (void)data;
        dispatch_async(dispatch_get_main_queue(), ^{
            NSHTTPURLResponse *http = !error && [res isKindOfClass:NSHTTPURLResponse.class] ?
                (NSHTTPURLResponse *)res : nil;
            BOOL verified = [[http valueForHTTPHeaderField:@"X-WatchLedger-Replica"] isEqual:@"verified"];
            BOOL ok = [WLEndpoint isEqualToString:sentEndpoint] && [WLToken isEqualToString:sentToken] &&
                canDeleteByDate((int)http.statusCode, verified, WLArchive[sid] == payload,
                                WLQueue[sid] != nil || [sid isEqual:WLCurrent[@"id"]], inRange);
            if (ok) {
                [WLArchive removeObjectForKey:sid];
                if (WLPersist()) { WLDeleteVerified(vc, ids, fromMs, toMs, deleted + 1, skipped); return; }
                WLArchive[sid] = payload;
            }
            WLDeleteVerified(vc, ids, fromMs, toMs, deleted, skipped + 1);
        });
    }] resume];
}
static void WLShowDateDelete(UIViewController *vc) {
    if (!WLToken.length) { WLAlert(vc, @"クラウド保存済みか確認できないため削除できません。"); return; }
    UIAlertController *d = [UIAlertController alertControllerWithTitle:@"日付を指定して端末から削除"
        message:@"開始日と終了日（その日を含みます）を入力してください。クラウドに保存済みと確認できた記録だけを端末から削除します。未送信の記録は削除されません。"
        preferredStyle:UIAlertControllerStyleAlert];
    for (NSString *ph in @[@"開始日 2026-01-01", @"終了日 2026-01-31"]) {
        [d addTextFieldWithConfigurationHandler:^(UITextField *t) {
            t.placeholder = ph; t.keyboardType = UIKeyboardTypeNumbersAndPunctuation;
            t.autocorrectionType = UITextAutocorrectionTypeNo;
            t.autocapitalizationType = UITextAutocapitalizationTypeNone;
        }];
    }
    __weak UIAlertController *weak = d;
    [d addAction:[UIAlertAction actionWithTitle:@"キャンセル" style:UIAlertActionStyleCancel handler:nil]];
    [d addAction:[UIAlertAction actionWithTitle:@"対象を確認" style:UIAlertActionStyleDefault handler:^(__unused UIAlertAction *a) {
        NSDate *from = WLParseDay(weak.textFields[0].text);
        NSDate *toDay = WLParseDay(weak.textFields[1].text);
        if (!from || !toDay || [toDay compare:from] == NSOrderedAscending) {
            WLAlert(vc, @"日付を 2026-01-01 の形式で、開始日≦終了日になるよう入力してください。");
            return;
        }
        long long fromMs = llround(from.timeIntervalSince1970 * 1000);
        long long toMs = llround([toDay dateByAddingTimeInterval:24 * 3600].timeIntervalSince1970 * 1000);
        NSMutableArray *ids = [NSMutableArray array];
        NSUInteger pendingInRange = 0;
        for (NSString *sid in WLArchive) {
            if (!inDeleteRange([WLArchive[sid][@"started"] longLongValue], fromMs, toMs)) continue;
            if (WLQueue[sid] || [sid isEqual:WLCurrent[@"id"]]) { ++pendingInRange; continue; }
            [ids addObject:sid];
        }
        if (!ids.count) {
            WLAlert(vc, [NSString stringWithFormat:
                @"その期間に削除できる送信済み記録はありません（未送信など対象外 %lu件）。",
                (unsigned long)pendingInRange]);
            return;
        }
        UIAlertController *confirm = [UIAlertController alertControllerWithTitle:@"削除の確認"
            message:[NSString stringWithFormat:
                @"%@ 〜 %@ の送信済み記録 %lu件が対象です（未送信など対象外 %lu件）。\n1件ずつクラウド保存を確認し、確認できたものだけ端末から削除します。クラウド側の記録は消えません。",
                weak.textFields[0].text, weak.textFields[1].text,
                (unsigned long)ids.count, (unsigned long)pendingInRange]
            preferredStyle:UIAlertControllerStyleAlert];
        [confirm addAction:[UIAlertAction actionWithTitle:@"キャンセル" style:UIAlertActionStyleCancel handler:nil]];
        [confirm addAction:[UIAlertAction actionWithTitle:@"削除する" style:UIAlertActionStyleDestructive handler:^(__unused UIAlertAction *a2) {
            WLDeleteVerified(vc, ids, fromMs, toMs, 0, 0);
        }]];
        [vc presentViewController:confirm animated:YES completion:nil];
    }]];
    [vc presentViewController:d animated:YES completion:nil];
}
static void WLShowLimits(UIViewController *vc) {
    Limits l = WLLimits();
    UIAlertController *d = [UIAlertController alertControllerWithTitle:@"保存上限を変更"
        message:@"端末内上限・未送信上限・容量上限(MiB)・警告%・整理開始%を入力してください。整理開始%を超えると、クラウド確認済みの古い記録から自動整理します。"
        preferredStyle:UIAlertControllerStyleAlert];
    NSArray *vals = @[@(l.saved), @(l.pending), @(l.bytes / MiB), @(l.warnPct), @(l.criticalPct)];
    NSArray *names = @[@"端末内上限(件)", @"未送信上限(件)", @"容量上限(MiB)", @"警告%", @"整理開始%"];
    for (NSUInteger i = 0; i < vals.count; i++) {
        [d addTextFieldWithConfigurationHandler:^(UITextField *t) {
            t.text = [vals[i] stringValue]; t.placeholder = names[i];
            t.keyboardType = UIKeyboardTypeNumberPad;
        }];
    }
    [d addAction:[UIAlertAction actionWithTitle:@"キャンセル" style:UIAlertActionStyleCancel handler:nil]];
    __weak UIAlertController *weak = d;
    [d addAction:[UIAlertAction actionWithTitle:@"保存" style:UIAlertActionStyleDefault handler:^(__unused UIAlertAction *a) {
        long long v[5];
        for (int i = 0; i < 5; i++) v[i] = weak.textFields[i].text.longLongValue;
        if (v[0] < 100 || v[1] < 10 || v[2] < 4 || v[3] < 1 || v[3] > 99 || v[4] <= v[3] || v[4] > 100) {
            WLAlert(vc, @"値を確認してください（件数100以上・未送信10以上・容量4MiB以上・警告%<整理開始%≦100）。"); return;
        }
        NSUserDefaults *defs = NSUserDefaults.standardUserDefaults;
        [defs setInteger:v[0] forKey:@"WatchLedger.LimitSaved"];
        [defs setInteger:v[1] forKey:@"WatchLedger.LimitPending"];
        [defs setInteger:v[2] forKey:@"WatchLedger.LimitMiB"];
        [defs setInteger:v[3] forKey:@"WatchLedger.WarnPct"];
        [defs setInteger:v[4] forKey:@"WatchLedger.CriticalPct"];
        WLShownWarning = 0;
        WLAlert(vc, @"保存上限を変更しました。");
    }]];
    [vc presentViewController:d animated:YES completion:nil];
}
void WLConfigure(UIViewController *vc) {
    WLInit();
    NSString *details = WLEndpoint ?
        [NSString stringWithFormat:@"%@\n%@%@\n未送信 %lu件・送信済み端末保管 %lu件\nログ領域 %.1f MiB / %@\n%@",
        WLEndpoint,WLModeText(),WLPaused()?@"（停止中）":@"",(unsigned long)WLQueue.count,
        (unsigned long)WLArchive.count,(double)WLFileBytes/MiB,WLMessage,
        WLStorageOK?WLWarningText(WLWarning()):@""] :
        @"既定では記録しません。有効にすると、動画ID・再生位置・倍速・時刻をあなたが指定するサーバーに送ります。YouTubeのログイン情報は送信しません。";
    UIAlertController *d = [UIAlertController alertControllerWithTitle:@"視聴ログの同期" message:details preferredStyle:UIAlertControllerStyleAlert];
    [d addAction:[UIAlertAction actionWithTitle:@"閉じる" style:UIAlertActionStyleCancel handler:nil]];
    if (WLEndpoint) {
        [d addAction:[UIAlertAction actionWithTitle:@"今すぐ同期" style:UIAlertActionStyleDefault handler:^(__unused UIAlertAction *a) {
            if (WLPaused()) { WLAlert(vc,@"先に記録・同期を再開してください。"); return; }
            WLCheckpoint(); WLNextTry=0; WLNextPrune=0; WLManualDrain=YES; WLSync();
        }]];
        [d addAction:[UIAlertAction actionWithTitle:@"送信する回線を選ぶ" style:UIAlertActionStyleDefault handler:^(__unused UIAlertAction *a) {
            WLShowMode(vc);
        }]];
        [d addAction:[UIAlertAction actionWithTitle:@"端末にあるログを書き出す" style:UIAlertActionStyleDefault handler:^(__unused UIAlertAction *a) {
            WLSharePending(vc);
        }]];
        [d addAction:[UIAlertAction actionWithTitle:@"保存上限を変更" style:UIAlertActionStyleDefault handler:^(__unused UIAlertAction *a) {
            WLShowLimits(vc);
        }]];
        [d addAction:[UIAlertAction actionWithTitle:@"日付を指定して端末から削除" style:UIAlertActionStyleDefault handler:^(__unused UIAlertAction *a) {
            WLShowDateDelete(vc);
        }]];
        [d addAction:[UIAlertAction actionWithTitle:WLPaused()?@"記録・同期を再開":@"記録・同期を停止（ログは残す）"
            style:UIAlertActionStyleDefault handler:^(__unused UIAlertAction *a) {
                BOOL pause = !WLPaused();
                if (pause) { WLClose(); [WLTask cancel]; WLManualDrain=NO; }
                [NSUserDefaults.standardUserDefaults setBool:pause forKey:WLPauseKey];
                if (!pause) { WLNextTry=0; WLTick(); }
            }]];
    } else {
        [d addTextFieldWithConfigurationHandler:^(UITextField *t) {
            t.placeholder=@"https://watch.example.com"; t.keyboardType=UIKeyboardTypeURL;
            t.autocorrectionType=UITextAutocorrectionTypeNo; t.autocapitalizationType=UITextAutocapitalizationTypeNone;
        }];
        [d addTextFieldWithConfigurationHandler:^(UITextField *t) {
            t.placeholder=@"端末専用トークン"; t.secureTextEntry=YES;
            t.autocorrectionType=UITextAutocorrectionTypeNo; t.autocapitalizationType=UITextAutocapitalizationTypeNone;
        }];
        __weak UIAlertController *weak = d;
        if (WLQueue.count || WLArchive.count) {
            d.message = WLMessage;
            [d addAction:[UIAlertAction actionWithTitle:@"端末にあるログを書き出す" style:UIAlertActionStyleDefault handler:^(__unused UIAlertAction *a) {
                WLSharePending(vc);
            }]];
        }
        [d addAction:[UIAlertAction actionWithTitle:@"記録を有効にする" style:UIAlertActionStyleDefault handler:^(__unused UIAlertAction *a) {
            NSString *url = [weak.textFields[0].text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
            NSString *token = [weak.textFields[1].text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
            if (!WLStorageOK || !WLURL(url) || !WLMatches(token,@"\\A[A-Za-z0-9_-]{32,128}\\z")) {
                WLAlert(vc,@"HTTPSのサーバーURLと端末専用トークンを確認してください。"); return;
            }
            if (!WLWritePair(@{@"endpoint":url,@"token":token})) {
                WLAlert(vc,@"この署名ではキーを保存できません。記録は開始していません。"); return;
            }
            WLEndpoint=url; WLToken=token; WLNextTry=0;
            WLStartTimer();
        }]];
    }
    [vc presentViewController:d animated:YES completion:nil];
}

#import "WatchHistory.inc"
