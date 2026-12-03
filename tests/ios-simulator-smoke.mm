// Synthetic-only executable; no YouTube, account login, cloud, or signing secrets.
#import "../ios/WatchLedger.mm"

static NSURL *doc(NSString *name) {
    NSURL *dir=[NSFileManager.defaultManager URLsForDirectory:NSDocumentDirectory inDomains:NSUserDomainMask].firstObject;
    return [dir URLByAppendingPathComponent:name];
}
static void require(BOOL ok, NSString *message) {
    if (!ok) @throw [NSException exceptionWithName:@"RetentionTest" reason:message userInfo:nil];
}
@interface LedgerSmokeDelegate : UIResponder <UIApplicationDelegate>
@property (nonatomic, strong) UIWindow *window;
@end
@implementation LedgerSmokeDelegate
- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)options {
    (void)application; (void)options;
    self.window=[[UIWindow alloc] initWithFrame:UIScreen.mainScreen.bounds];
    self.window.rootViewController=[UIViewController new];
    [self.window makeKeyAndVisible];
    NSString *phase=NSProcessInfo.processInfo.arguments.lastObject;
    NSString *result=@"ok";
    @try {
        WLFile=doc(@"synthetic-ledger.json");
        WLEndpoint=@"https://example.test";
        WLToken=[@"t" stringByPaddingToLength:40 withString:@"t" startingAtIndex:0];
        WLArchive=[NSMutableDictionary new]; WLQueue=[NSMutableDictionary new]; WLReplicaMissing=[NSMutableSet new];
        WLStorageOK=WLLoadFile();
        require(WLStorageOK,@"cannot open store");
        if ([phase isEqual:@"write"]) {
            require(!WLQueue.count && !WLArchive.count,@"store was not empty");
            WLBegin(@"aaaaaaaaaaa",0);
            require(WLCurrent!=nil,@"cannot start recording");
            WLEvent(@"watch",0,10000,2000,5000);
            WLClose();
            NSString *sid=WLQueue.allKeys.firstObject;
            require(sid!=nil,@"no queued record");
            NSDictionary *payload=WLQueue[sid];
            NSURL *correct=WLFile;
            WLFile=[doc(@"missing-dir") URLByAppendingPathComponent:@"no.json"];
            WLAcknowledge(sid,payload);
            require(WLQueue[sid]==payload && !WLArchive[sid],@"failed write dropped pending log");
            WLFile=correct;
            WLAcknowledge(sid,payload);
            require(!WLQueue[sid] && WLArchive[sid]==payload,@"confirmed log not stored on the phone");
            WLBegin(@"bbbbbbbbbbb",0);
            WLClose();
            require(WLQueue.count==1 && WLArchive.count==1,@"next pending not retained");
        } else if ([phase isEqual:@"read"]) {
            require(WLQueue.count==1 && WLArchive.count==1,@"record missing after relaunch");
            NSDictionary *sent=WLArchive.allValues.firstObject, *pending=WLQueue.allValues.firstObject;
            require([sent[@"video"] isEqual:@"aaaaaaaaaaa"] && [pending[@"video"] isEqual:@"bbbbbbbbbbb"],@"bad history split");
            require([sent[@"events"][1] isEqual:@[@"watch",@0,@10000,@2000,@5000]],@"playback interval changed");
        } else require(NO,@"unknown phase");
    } @catch (NSException *exc) { result=exc.reason; }
    [result writeToURL:doc([phase stringByAppendingString:@".txt"]) atomically:YES encoding:NSUTF8StringEncoding error:nullptr];
    return YES;
}
@end
int main(int argc, char **argv) {
    @autoreleasepool { return UIApplicationMain(argc,argv,nil,NSStringFromClass(LedgerSmokeDelegate.class)); }
}
