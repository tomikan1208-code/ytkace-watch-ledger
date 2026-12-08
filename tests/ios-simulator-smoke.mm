// Synthetic-only executable; no YouTube, account login, cloud, or signing secrets.
#import "../ios/WatchLedger.mm"

static NSURL *doc(NSString *name) {
    NSURL *dir=[NSFileManager.defaultManager URLsForDirectory:NSDocumentDirectory inDomains:NSUserDomainMask].firstObject;
    return [dir URLByAppendingPathComponent:name];
}
static void require(BOOL ok, NSString *message) {
    if (!ok) @throw [NSException exceptionWithName:@"RetentionTest" reason:message userInfo:nil];
}
@interface LedgerSmokeVideo : NSObject
@property (nonatomic, copy) NSString *videoId;
@property (nonatomic, copy) NSString *videoTitle;
@property (nonatomic, copy) NSString *channelTitle;
@end
@implementation LedgerSmokeVideo
@end

// Synthetic view controllers named like the pinned client to exercise containment.
@interface YTShortsPlayerViewController : UIViewController
@end
@implementation YTShortsPlayerViewController
@end
@interface YTWatchViewController : UIViewController
@end
@implementation YTWatchViewController
@end

static void CheckPlaybackSurface(UIWindow *window) {
    UIViewController *host=window.rootViewController;
    UIViewController *shorts=[YTShortsPlayerViewController new], *watch=[YTWatchViewController new];
    UIViewController *player=[UIViewController new];
    require(WLPlaybackSurface(player)==nil,@"detached player guessed a surface");
    [host addChildViewController:shorts]; [host.view addSubview:shorts.view]; [shorts didMoveToParentViewController:host];
    [shorts addChildViewController:watch]; [shorts.view addSubview:watch.view]; [watch didMoveToParentViewController:shorts];
    [watch addChildViewController:player]; [watch.view addSubview:player.view]; [player didMoveToParentViewController:watch];
    require([WLPlaybackSurface(player) isEqual:@"shorts"],@"did not find Shorts above shared watch layer");
    [watch willMoveToParentViewController:nil]; [watch.view removeFromSuperview]; [watch removeFromParentViewController];
    [host addChildViewController:watch]; [host.view addSubview:watch.view]; [watch didMoveToParentViewController:host];
    require([WLPlaybackSurface(player) isEqual:@"regular"],@"did not detect normal watch surface");
}

static id SmokeCachedResponse(NSString *video) {
    return [video isEqual:@"aaaaaaaaaaa"] ?
        @{@"playerData":@{@"videoDetails":@{@"videoId":video,@"author":@"番組/Ch"}}} : nil;
}
static void CheckMetadataDigest() {
    NSMutableDictionary *record=[@{@"id":@"11111111-1111-1111-1111-111111111111",
        @"video":@"aaaaaaaaaaa",@"started":@1735689600000LL,@"revision":@1,
        @"events":@[@[@"open",@0,@0,@0,@0]]} mutableCopy];
    require([WLContentDigest(record) isEqual:@"719b8555233456f2114f2204715be51ac9d1f0390df6df0076a98015eceecb48"],
            @"legacy canonical digest changed");
    record[@"title"]=@"試聴/😀 \"test\" \\ after";
    record[@"channel"]=@"番組/Ch";
    require([WLContentDigest(record) isEqual:@"ae901283634e284482f429b2ef0248e48806a3d381b4fe73d63a0b76bbe7b2fa"],
            @"canonical digest disagrees with worker JSON.stringify");
    NSDictionary *workerFixture=@{@"id":@"00000000-0000-0000-0000-000000000001",
        @"video":@"aaaaaaaaaaa",@"started":@1796230800000LL,@"revision":@4,
        @"events":@[@[@"open",@0,@0,@0,@0],@[@"watch",@0,@10000,@2000,@5000],@[@"end",@10000,@10000,@0,@0]],
        @"title":@"日本語/abc \"題名\" 😀",@"channel":@"テスト <ch> & 🧪"};
    require([WLContentDigest(workerFixture) isEqual:@"db39afd6ac2f82074bdce7bb09a9c1fcb3f0ed6f48d585b09cd7d8e2169d5ea6"],
            @"shared Worker/Python/iOS golden payload digest changed");
}
static UIView *smokeView(UIView *root, NSString *identifier) {
    if ([root.accessibilityIdentifier isEqual:identifier]) return root;
    for (UIView *view in root.subviews) { UIView *match=smokeView(view,identifier); if (match) return match; }
    return nil;
}
static BOOL smokeText(UIView *root, NSString *text) {
    if ([root isKindOfClass:UILabel.class] && [((UILabel *)root).text isEqual:text]) return YES;
    for (UIView *view in root.subviews) if (smokeText(view,text)) return YES;
    return NO;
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
        [NSUserDefaults.standardUserDefaults setBool:NO forKey:WLThumbKey];
        WLFile=doc(@"synthetic-ledger.json");
        WLEndpoint=@"https://example.test";
        WLToken=[@"t" stringByPaddingToLength:40 withString:@"t" startingAtIndex:0];
        WLArchive=[NSMutableDictionary new]; WLQueue=[NSMutableDictionary new]; WLReplicaMissing=[NSMutableSet new];
        WLStorageOK=WLLoadFile();
        require(WLStorageOK,@"cannot open store");
        if ([phase isEqual:@"write"]) {
            require(!WLQueue.count && !WLArchive.count,@"store was not empty");
            CheckMetadataDigest();
            CheckPlaybackSurface(self.window);
            NSMutableString *emoji=[NSMutableString new];
            for (NSUInteger n=0;n<200;++n) [emoji appendString:@"😀"];
            NSString *longValue=[NSString stringWithFormat:@"  %@😀x  ",emoji];
            require([WLMetadataText(longValue) isEqual:emoji],@"metadata exceeded Unicode limit or split a scalar");
            require([WLMetadataText(@" \t\n ") length]==0,@"blank metadata accepted");
            require([WLMetadataText(@" タイトル\n改行\x7F チャンネル ") isEqual:@"タイトル 改行  チャンネル"],
                    @"control characters were not sanitized");
            WLVideo=@"aaaaaaaaaaa";
            WLBegin(@"aaaaaaaaaaa",0,@"shorts");
            require(WLCurrent!=nil,@"cannot start recording");
            long long firstRevision=[WLCurrent[@"revision"] longLongValue];
            WLFindMetadata(@{@"contentPlayerResponse":@{@"videoDetails":@{
                @"videoId":@"bbbbbbbbbbb",@"title":@"wrong video",@"author":@"wrong channel"}}},
                @{@"videoId":@"aaaaaaaaaaa",@"videoDetails":@{@"title":@"unattributed"}},nil);
            require(!WLCurrent[@"title"] && !WLCurrent[@"channel"],@"metadata from unmatched model attached");
            LedgerSmokeVideo *video=[LedgerSmokeVideo new];
            video.videoId=WLVideo; video.videoTitle=@" 試聴/😀 \"test\" \\ after ";
            WLFindMetadata(nil,video,nil);
            require([WLCurrent[@"title"] isEqual:@"試聴/😀 \"test\" \\ after"] && !WLCurrent[@"channel"],
                    @"late exact-ID title missing");
            WLResponseCache=SmokeCachedResponse;
            WLFindMetadata(nil,nil,nil);
            require([WLCurrent[@"channel"] isEqual:@"番組/Ch"],@"cached exact-ID channel missing");
            WLCheckpoint();
            require([WLCurrent[@"revision"] longLongValue]>firstRevision,@"metadata did not bump revision");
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
            WLBegin(@"bbbbbbbbbbb",0,nil);
            require(!WLCurrent[@"title"] && !WLCurrent[@"channel"],@"video transition leaked old metadata");
            WLStartPause(1000);
            WLPauseDuration=12345;
            WLCheckpoint();
            NSString *pausedId=WLCurrent[@"id"];
            long long pausedRev=[WLCurrent[@"revision"] longLongValue];
            require([WLQueue[pausedId][@"events"][1] isEqual:@[@"pause",@1000,@1000,@0,@12345]],
                    @"checkpoint during active pause did not flush elapsed pause duration");
            WLPauseDuration=23456;
            WLCheckpoint();
            require([WLCurrent[@"revision"] longLongValue]>pausedRev && WLEvents.count==2 &&
                    [WLQueue[pausedId][@"events"][1] isEqual:@[@"pause",@1000,@1000,@0,@23456]],
                    @"subsequent pause checkpoint did not extend the same pause event");
            // Simulate forced termination while still paused (no WLClose()).
            require(WLQueue.count==1 && WLArchive.count==1,@"next pending not retained");
        } else if ([phase isEqual:@"read"] || [phase isEqual:@"detail"]) {
            require(WLQueue.count==1 && WLArchive.count==1,@"record missing after relaunch");
            NSDictionary *sent=WLArchive.allValues.firstObject, *pending=WLQueue.allValues.firstObject;
            require([sent[@"video"] isEqual:@"aaaaaaaaaaa"] && [pending[@"video"] isEqual:@"bbbbbbbbbbb"],@"bad history split");
            require([sent[@"surface"] isEqual:@"shorts"] && !pending[@"surface"],@"playback surface did not persist correctly");
            require([sent[@"events"][1] isEqual:@[@"watch",@0,@10000,@2000,@5000]],@"playback interval changed");
            require(pending[@"events"] && [pending[@"events"] count]==2 &&
                    [pending[@"events"][1] isEqual:@[@"pause",@1000,@1000,@0,@23456]],
                    @"in-progress pause duration was lost across forced termination");
            require([sent[@"title"] isEqual:@"試聴/😀 \"test\" \\ after"] &&
                    [sent[@"channel"] isEqual:@"番組/Ch"] && !pending[@"title"],@"metadata not preserved after relaunch");
            require(WLHistorySnapshot().count==2,@"native history omitted local records");
            require(WLHistoryWall(sent)==5000 && WLHistoryWall(pending)==0,@"native history confused real time and media time");
            NSMutableDictionary *cloud=[sent mutableCopy];
            cloud[@"revision"]=@([sent[@"revision"] longLongValue]+1);
            require(WLHistoryRemoteRow(cloud),@"native history rejected compatible cloud record");
            NSDictionary *same=WLHistoryMerge(WLHistorySnapshot(),@{sent[@"id"]:cloud});
            require(same.count==2 && same[sent[@"id"]]==cloud,@"native history showed duplicate or older revision");
            WLHistoryController *history=[[WLHistoryController alloc] initWithStyle:UITableViewStylePlain];
            UINavigationController *nav=[[UINavigationController alloc] initWithRootViewController:history];
            nav.view.tintColor=UIColor.labelColor;
            self.window.rootViewController=nav;
            [history loadViewIfNeeded];
            [history reloadHistory];
            require(history.all.count==2 && history.days.count>=1,@"history list did not load");
            history.filter.selectedSegmentIndex=2;
            [history updateRows];
            require(history.days.count==1 && history.days[0].count==1,@"Shorts filter included unknown surface");
            // Test navigation first. Then swap in clearly synthetic, realistic fixture rows for screenshots.
            [history tableView:history.tableView didSelectRowAtIndexPath:[NSIndexPath indexPathForRow:0 inSection:0]];
            require(nav.topViewController!=history,@"native detail navigation failed");
            [nav popToRootViewControllerAnimated:NO];
            long long now=(long long)(NSDate.date.timeIntervalSince1970*1000);
            NSMutableDictionary *sample=[sent mutableCopy];
            sample[@"started"]=@(now-3600000);
            sample[@"title"]=@"写真から部屋を3Dにする";
            sample[@"channel"]=@"3D実験ノート";
            sample[@"surface"]=@"regular";
            sample[@"events"]=@[@[@"watch",@0,@35000,@1000,@35000],@[@"watch",@35000,@150000,@2000,@57500],
                @[@"seek",@150000,@85000,@0,@0],@[@"watch",@85000,@130000,@1500,@30000]];
            WLArchive[sample[@"id"]]=sample;
            NSArray *labels=@[@[@"ねこの視点で散歩してみた",@"日常の断片",@"shorts"],
                @[@"移動ロボットの旋回を比べる",@"工作室ログ",@"regular"],
                @[@"雨の駅を歩く",@"街角メモ",@"regular"],
                @[@"30秒でわかる立体音響",@"音の観察帳",@"shorts"]];
            for (NSUInteger i=0;i<labels.count;i++) {
                NSArray *parts=labels[i];
                NSString *sid=[[NSUUID UUID] UUIDString].lowercaseString;
                WLQueue[sid]=@{@"id":sid,@"video":[NSString stringWithFormat:@"sampleabc%02lu",(unsigned long)i],
                    @"started":@(now-(3+i*12)*3600000LL),@"revision":@1,@"title":parts[0],@"channel":parts[1],
                    @"surface":parts[2],@"events":@[@[@"watch",@0,@42000,@1500,@28000]]};
            }
            [WLQueue removeObjectForKey:pending[@"id"]];
            require([WLThumbURL(@"aqz-KE-bpKQ").host isEqual:@"i.ytimg.com"] && WLThumbURL(@"../not-safe")==nil,@"thumbnail origin validation failed");
            NSArray *overlap=[WLHistoryPlayCounts(@[sample]) filteredArrayUsingPredicate:
                [NSPredicate predicateWithBlock:^BOOL(id span,__unused NSDictionary *bindings){
                    return [span[3] longLongValue]>=2;
                }]];
            require(overlap.count==1 && [overlap[0][1] longLongValue]==85000 &&
                [overlap[0][2] longLongValue]==130000 && [overlap[0][3] intValue]==2,@"rewind overlap counted incorrectly");
            NSDictionary *jitter=@{@"events":@[@[@"watch",@0,@5000,@1000,@5000],@[@"watch",@4800,@9000,@1000,@4200]]};
            NSArray *singlePass=WLHistoryPlayCounts(@[jitter]);
            require(singlePass.count==1 && [singlePass[0][3] intValue]==1,@"same pass jitter counted as a rewatch");
            NSMutableArray *scaled=[NSMutableArray new];
            for (long long i=0;i<7;i++) [scaled addObject:@{@"events":@[
                @[@"watch",@(1000+i*1000),@8000,@1000,@(7000-i*1000)]]}];
            NSArray *counted=WLHistoryPlayCounts(scaled);
            CGFloat h4=0,h5=0,s4=0,s5=0,v4=0,v5=0;
            require([WLHistoryRepeatColor(4,7) getHue:&h4 saturation:&s4 brightness:&v4 alpha:nullptr]
                && [WLHistoryRepeatColor(5,7) getHue:&h5 saturation:&s5 brightness:&v5 alpha:nullptr]
                && fabs(fmod(h4-h5+1.0,1.0)-1.0/7)<0.0001
                && fabs(s4-s5)<0.0001 && fabs(v4-v5)<0.0001,@"replay hues must be equally spaced on the wheel");
            require(counted.count==7 && [counted[3][3] intValue]==4 && [counted[6][3] intValue]==7
                && ![WLHistoryRepeatColor(4,7) isEqual:WLHistoryRepeatColor(5,7)]
                && ![WLHistoryRepeatColor(4,7) isEqual:WLHistoryRepeatColor(4,4)],
                @"repeat colours must use an exact count and a video-dependent maximum");
            NSDictionary *prior=@{@"id":@"92c1547c-0c9d-488e-b314-4b73df2b62d9",
                @"video":sample[@"video"],@"started":@(now-28800000),@"revision":@1,
                @"events":@[@[@"watch",@5000,@15000,@1000,@10000]]};
            WLArchive[prior[@"id"]]=prior;
            UIGraphicsImageRenderer *fixture=[[UIGraphicsImageRenderer alloc] initWithSize:CGSizeMake(320,180)];
            for (NSDictionary *item in WLHistorySnapshot().allValues) {
                UIColor *color=[item[@"surface"] isEqual:@"shorts"]?[UIColor colorWithRed:.50 green:.32 blue:.42 alpha:1]:
                    [UIColor colorWithRed:.20 green:.34 blue:.43 alpha:1];
                UIImage *image=[fixture imageWithActions:^(__unused UIGraphicsImageRendererContext *ctx){
                    [color setFill]; UIRectFill(CGRectMake(0,0,320,180));
                    [UIColor.whiteColor setFill];
                    UIBezierPath *tri=[UIBezierPath bezierPath]; [tri moveToPoint:CGPointMake(143,68)];
                    [tri addLineToPoint:CGPointMake(181,90)]; [tri addLineToPoint:CGPointMake(143,112)]; [tri closePath]; [tri fill];
                }];
                [WLThumbCache() setObject:image forKey:item[@"video"]];
            }
            [NSUserDefaults.standardUserDefaults setBool:YES forKey:WLThumbKey];
            history.filter.selectedSegmentIndex=3;
            [history reloadHistory];
            require(history.days.count==1 && history.days[0].count==5,@"video view did not group by ID");
            UITableViewCell *first=[history tableView:history.tableView cellForRowAtIndexPath:[NSIndexPath indexPathForRow:0 inSection:0]];
            require([(UIListContentConfiguration *)first.contentConfiguration image].size.width==320,@"cached thumbnail not shown");

            if ([phase isEqual:@"detail"]) {
                [UIView setAnimationsEnabled:NO];
                [history tableView:history.tableView didSelectRowAtIndexPath:[NSIndexPath indexPathForRow:0 inSection:0]];
                UIViewController *page=nav.topViewController;
                require([page.view.accessibilityIdentifier isEqual:@"WatchLedgerCumulative"] &&
                    smokeText(page.view,@"実再生 2分12秒 · 2セッション"),@"video detail did not aggregate both sessions");
                UISegmentedControl *selector=(UISegmentedControl *)smokeView(page.view,@"WatchLedgerDetailScope");
                selector.selectedSegmentIndex=1;
                [selector sendActionsForControlEvents:UIControlEventValueChanged];
                require(smokeView(page.view,@"WatchLedgerTrajectory")!=nil,@"single-session trajectory did not render");
                require([page.view.accessibilityIdentifier isEqual:@"WatchLedgerSingle"] &&
                    smokeText(page.view,@"この回の実再生 2分2秒"),@"switching modes changed the chosen session or retained total");
                UIButton *choose=(UIButton *)smokeView(page.view,@"WatchLedgerChooseSession");
                [choose sendActionsForControlEvents:UIControlEventPrimaryActionTriggered];
                require([nav.topViewController isKindOfClass:WLSessionPicker.class],@"session picker did not open");
                WLSessionPicker *picker=(WLSessionPicker *)nav.topViewController;
                require(picker.rows.count==2,@"session picker included unrelated videos");
                [picker tableView:picker.tableView didSelectRowAtIndexPath:[NSIndexPath indexPathForRow:1 inSection:0]];
                require(nav.topViewController==page,@"picker did not return to the same detail controller");
                require([page.view.accessibilityIdentifier isEqual:@"WatchLedgerSingle"],@"older session did not enter single mode");
                require(smokeText(page.view,@"この回の実再生 10秒"),@"older session's watch time was not 10 seconds");
                require(!smokeText(page.view,@"2×"),@"older session included the latest session's 2x lane");
                selector=(UISegmentedControl *)smokeView(page.view,@"WatchLedgerDetailScope");
                selector.selectedSegmentIndex=0;
                [selector sendActionsForControlEvents:UIControlEventValueChanged];
                require(smokeText(page.view,@"実再生 2分12秒 · 2セッション"),@"switching back lost cumulative totals");
                [UIView setAnimationsEnabled:YES];
            }

        } else require(NO,@"unknown phase");
    } @catch (NSException *exc) { result=exc.reason; }
    [result writeToURL:doc([phase stringByAppendingString:@".txt"]) atomically:YES encoding:NSUTF8StringEncoding error:nullptr];
    return YES;
}
@end
int main(int argc, char **argv) {
    @autoreleasepool { return UIApplicationMain(argc,argv,nil,NSStringFromClass(LedgerSmokeDelegate.class)); }
}
