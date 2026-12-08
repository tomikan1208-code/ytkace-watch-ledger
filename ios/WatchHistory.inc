#include <algorithm>
#include <map>
#include <vector>

// Included by WatchLedger.mm; all store access below is on the main thread.
static NSDictionary *WLHistorySnapshot() {
    NSMutableDictionary *result = [WLArchive mutableCopy] ?: [NSMutableDictionary new];
    [result addEntriesFromDictionary:WLQueue ?: @{}];
    if (WLCurrent && WLEvents) {
        WLSyncPause();
        NSMutableDictionary *active = [WLCurrent mutableCopy];
        active[@"events"] = [WLEvents copy];
        result[active[@"id"]] = [active copy];
    }
    return result;
}
static NSArray<NSArray *> *WLHistoryWatch(NSDictionary *row) {
    NSMutableArray *watch = [NSMutableArray new];
    for (id raw in row[@"events"]) {
        if (![raw isKindOfClass:NSArray.class] || [raw count] != 5) continue;
        NSArray *e = raw;
        if (![e[0] isEqual:@"watch"]) continue;
        BOOL numbers = YES;
        for (NSUInteger i=1;i<5;i++) if (![e[i] isKindOfClass:NSNumber.class]) numbers=NO;
        if (numbers && [e[1] longLongValue]>=0 && [e[2] longLongValue]>[e[1] longLongValue] &&
            [e[3] intValue]>0 && [e[4] longLongValue]>0 && [e[4] longLongValue]<=604800000)
            [watch addObject:e];
    }
    return watch;
}
static long long WLHistoryWall(NSDictionary *row) {
    long long sum=0;
    for (NSArray *event in WLHistoryWatch(row)) sum += [event[4] longLongValue];
    return sum;
}
static NSString *WLHistoryTime(long long ms) {
    long long s=ms/1000;
    if (ms>0 && s==0) return @"1秒未満";
    if (s>=3600) return [NSString stringWithFormat:@"%lld時間%lld分",s/3600,s/60%60];
    if (s>=60) return [NSString stringWithFormat:@"%lld分%lld秒",s/60,s%60];
    return [NSString stringWithFormat:@"%lld秒",s];
}
static NSDate *WLHistoryDate(NSDictionary *row) {
    return [NSDate dateWithTimeIntervalSince1970:[row[@"started"] doubleValue]/1000.0];
}
static NSString *WLHistoryTitle(NSDictionary *row) {
    NSString *title = WLMetadataText(row[@"title"]);
    return title.length ? title : row[@"video"];
}
static NSString *WLHistoryChannel(NSDictionary *row) {
    return WLMetadataText(row[@"channel"]) ?: @"";
}
static NSString *WLHistorySurface(NSDictionary *row) {
    if ([row[@"surface"] isEqual:@"shorts"]) return @"ショート";
    if ([row[@"surface"] isEqual:@"regular"]) return @"通常動画";
    return @"再生画面不明";
}
static BOOL WLHistoryRemoteRow(id value) {
    if (![value isKindOfClass:NSDictionary.class]) return NO;
    NSDictionary *d=value;
    return WLMatches(d[@"id"],@"\\A[0-9a-fA-F-]{36}\\z") &&
        WLMatches(d[@"video"],@"\\A[A-Za-z0-9_-]{11}\\z") &&
        [d[@"started"] isKindOfClass:NSNumber.class] && [d[@"started"] doubleValue]>0 &&
        [d[@"started"] doubleValue]<=4102444800000.0 &&
        [d[@"revision"] isKindOfClass:NSNumber.class] &&
        [d[@"events"] isKindOfClass:NSArray.class] && [d[@"events"] count]<=600;
}
static NSDictionary *WLHistoryMerge(NSDictionary *local, NSDictionary *cloud) {
    NSMutableDictionary *all=[cloud mutableCopy] ?: [NSMutableDictionary new];
    [local enumerateKeysAndObjectsUsingBlock:^(id sid,id row,__unused BOOL *stop){
        id remote=all[sid];
        if (!remote || [row[@"revision"] longLongValue]>=[remote[@"revision"] longLongValue]) all[sid]=row;
    }];
    return all;
}
static UIColor *WLHistoryRate(int rate) {
    if (rate>=2000) return [UIColor colorWithRed:0.84 green:0.21 blue:0.29 alpha:1];
    if (rate>1000) return [UIColor colorWithRed:0.90 green:0.46 blue:0.20 alpha:1];
    if (rate<1000) return [UIColor colorWithRed:0.35 green:0.49 blue:0.74 alpha:1];
    return UIColor.secondaryLabelColor;
}
static NSString *const WLThumbKey=@"WatchLedger.HistoryThumbnails";
static BOOL WLThumbsEnabled() {
    return ![NSUserDefaults.standardUserDefaults objectForKey:WLThumbKey] ||
        [NSUserDefaults.standardUserDefaults boolForKey:WLThumbKey];
}
static NSURL *WLThumbURL(NSString *video) {
    if (!WLMatches(video,@"\\A[A-Za-z0-9_-]{11}\\z")) return nil;
    return [NSURL URLWithString:[NSString stringWithFormat:@"https://i.ytimg.com/vi/%@/mqdefault.jpg",video]];
}
static NSCache<NSString *,UIImage *> *WLThumbCache() {
    static NSCache<NSString *,UIImage *> *cache;
    static dispatch_once_t once;
    dispatch_once(&once,^{cache=[NSCache new]; cache.countLimit=48; cache.totalCostLimit=12*1024*1024;});
    return cache;
}
static NSURLSessionDataTask *WLThumbLoad(NSString *video,void (^done)(UIImage *)) {
    NSURL *url=WLThumbURL(video);
    if (!url || !WLThumbsEnabled()) return nil;
    UIImage *cached=[WLThumbCache() objectForKey:video];
    if (cached) { done(cached); return nil; }
    NSMutableURLRequest *request=[NSMutableURLRequest requestWithURL:url];
    request.HTTPShouldHandleCookies=NO;
    [request setValue:@"image/jpeg" forHTTPHeaderField:@"Accept"];
    NSURLSessionDataTask *task=[WLNetwork() dataTaskWithRequest:request completionHandler:
        ^(NSData *data,NSURLResponse *response,NSError *error) {
        NSHTTPURLResponse *http=[response isKindOfClass:NSHTTPURLResponse.class]?(NSHTTPURLResponse *)response:nil;
        if (error || http.statusCode!=200 || data.length<32 || data.length>512*1024 ||
            ![http.MIMEType.lowercaseString isEqualToString:@"image/jpeg"]) return;
        dispatch_async(dispatch_get_main_queue(),^{
            if (!WLThumbsEnabled()) return;
            UIImage *original=[UIImage imageWithData:data];
            if (original.size.width<120 || original.size.width>1280 ||
                original.size.height<90 || original.size.height>720) return;
            CGSize size=CGSizeMake(320,180);
            UIGraphicsImageRendererFormat *format=[UIGraphicsImageRendererFormat preferredFormat];
            format.scale=1; format.opaque=YES;
            UIGraphicsImageRenderer *renderer=[[UIGraphicsImageRenderer alloc] initWithSize:size format:format];
            UIImage *result=[renderer imageWithActions:^(__unused UIGraphicsImageRendererContext *context){
                CGFloat fit=MAX(size.width/original.size.width,size.height/original.size.height);
                CGSize r=CGSizeMake(original.size.width*fit,original.size.height*fit);
                [original drawInRect:CGRectMake((size.width-r.width)/2,(size.height-r.height)/2,r.width,r.height)];
            }];
            [WLThumbCache() setObject:result forKey:video cost:320*180*4];
            done(result);
        });
    }];
    [task resume];
    return task;
}
@interface WLHistoryCell : UITableViewCell
@property(nonatomic,copy) NSString *video;
@property(nonatomic,strong) NSURLSessionDataTask *imageTask;
@end
@implementation WLHistoryCell
- (void)prepareForReuse {
    [super prepareForReuse];
    [self.imageTask cancel]; self.imageTask=nil; self.video=nil;
}
@end
static void WLThumbPut(WLHistoryCell *cell,UIImage *image) {
    UIListContentConfiguration *c=[(UIListContentConfiguration *)cell.contentConfiguration copy];
    c.image=image;
    c.imageProperties.maximumSize=CGSizeMake(108,61);
    c.imageProperties.cornerRadius=6;
    c.imageProperties.tintColor=nil;
    cell.contentConfiguration=c;
}
static UIColor *WLHistoryRepeatColor(long long count,long long maxCount) {
    if (maxCount>=4) {
        if (count==0) return [UIColor colorWithRed:215.0/255 green:219.0/255 blue:226.0/255 alpha:1];
        CGFloat hue=fmod(570.0-360.0*(count-1)/maxCount,360.0)/360.0;
        // HSV equivalent of the Web chart's HSL(hue, 76%, 50%).
        return [UIColor colorWithHue:hue saturation:0.76/0.88 brightness:0.88 alpha:1];
    }
    if (count==3) return UIColor.systemBlueColor;
    return UIColor.systemTealColor;
}
@interface WLPlaybackTrajectory : UIView
@property(nonatomic,copy) NSArray<NSArray *> *events;
@end
@implementation WLPlaybackTrajectory
- (void)drawRect:(CGRect)rect {
    (void)rect;
    CGRect plot=CGRectInset(self.bounds,8,0);
    plot.origin.x+=40; plot.size.width-=47; plot.origin.y=23; plot.size.height-=58;
    if (plot.size.width<30 || plot.size.height<35) return;
    NSMutableArray<NSArray *> *lines=[NSMutableArray new];
    long long elapsed=0, end=0;
    BOOL timedPause=NO, compressedPause=NO, pendingGap=NO;
    long long previous=-1;
    for (id raw in self.events) {
        if (![raw isKindOfClass:NSArray.class] || [raw count]!=5) continue;
        NSArray *e=raw;
        if (![e[1] isKindOfClass:NSNumber.class] || ![e[2] isKindOfClass:NSNumber.class] ||
            ![e[3] isKindOfClass:NSNumber.class] || ![e[4] isKindOfClass:NSNumber.class]) continue;
        long long a=[e[1] longLongValue], b=[e[2] longLongValue], wall=[e[4] longLongValue];
        int rate=[e[3] intValue], kind=0;
        if (a<0 || b<0 || a>604800000 || b>604800000) continue;
        if ([e[0] isEqual:@"open"]) { if(previous<0) previous=a; continue; }
        if ([e[0] isEqual:@"unknown"] || [e[0] isEqual:@"waiting"]) { pendingGap=YES; continue; }
        if ([e[0] isEqual:@"watch"] && wall>0 && wall<=86400000 && rate>0) kind=1;
        else if ([e[0] isEqual:@"seek"] && a!=b) kind=b>a?2:3;
        else if ([e[0] isEqual:@"pause"]) kind=4;
        if (!kind) continue;
        if(previous>=0 && (pendingGap || std::abs(a-previous)>=1000)) {
            [lines addObject:@[@(elapsed),@(previous),@(elapsed),@(a),@5,@0,@0]];
            end=MAX(end,previous);
        }
        pendingGap=NO; previous=b;
        long long next=elapsed+(kind==1?wall:kind==4?std::min(10000LL,std::max(0LL,wall)):0);
        if (kind==4 && wall>0) timedPause=YES;
        if (kind==4 && wall>=10000) compressedPause=YES;
        [lines addObject:@[@(elapsed),@(a),@(next),@(b),@(kind),@(rate),@(wall)]];
        elapsed=next; end=MAX(end,MAX(a,b));
    }
    if (pendingGap && previous>=0) {
        [lines addObject:@[@(elapsed),@(previous),@(elapsed),@(previous),@5,@0,@0]];
        end=MAX(end,previous);
    }
    if (!lines.count) return;
    auto nice=[](long long v) -> CGFloat {
        CGFloat base=ceil(MAX(4000LL,v)/4000.0)*4000.0;
        return base;
    };
    CGFloat xmax=nice(elapsed),ymax=nice(end);
    auto x=[&](CGFloat t){return CGRectGetMinX(plot)+t/xmax*CGRectGetWidth(plot);};
    auto y=[&](CGFloat p){return CGRectGetMaxY(plot)-p/ymax*CGRectGetHeight(plot);};
    auto stamp=[](long long n){return [NSString stringWithFormat:@"%lld:%02lld",n/60000,n/1000%60];};
    auto caption=[](NSString *text,CGFloat a,CGFloat b,UIColor *tone,BOOL centered){
        NSDictionary *attrs=@{NSFontAttributeName:[UIFont monospacedDigitSystemFontOfSize:10 weight:UIFontWeightRegular],
            NSForegroundColorAttributeName:tone};
        CGFloat width=[text sizeWithAttributes:attrs].width;
        [text drawAtPoint:CGPointMake(centered?a-width/2:a,b) withAttributes:attrs];
    };
    UIColor *muted=UIColor.secondaryLabelColor;
    caption(@"動画内の位置",x(0),2,muted,NO);
    for (int i=0;i<=4;++i) {
        CGFloat X=x(xmax*i/4),Y=y(ymax*i/4);
        UIBezierPath *grid=[UIBezierPath bezierPath];
        [grid moveToPoint:CGPointMake(X,y(0))]; [grid addLineToPoint:CGPointMake(X,y(ymax))];
        [grid moveToPoint:CGPointMake(x(0),Y)]; [grid addLineToPoint:CGPointMake(x(xmax),Y)];
        [UIColor.separatorColor setStroke]; grid.lineWidth=.6; [grid stroke];
        caption(stamp(xmax*i/4),X,y(0)+4,muted,YES);
        caption(stamp(ymax*i/4),CGRectGetMinX(plot)/2,Y-6,muted,YES);
    }
    caption(compressedPause?@"表示上の経過時間（長い停止は省略）":timedPause?@"記録上の経過時間":@"再生した時間（停止時間を除く）",
        CGRectGetMidX(plot),y(0)+20,muted,YES);
    for (NSArray *e in lines) {
        CGFloat X=x([e[0] doubleValue]),Y=y([e[1] doubleValue]);
        CGFloat U=x([e[2] doubleValue]),V=y([e[3] doubleValue]);
        int kind=[e[4] intValue],rate=[e[5] intValue];
        UIColor *color=kind==2?UIColor.systemGreenColor:kind==3?UIColor.systemPinkColor:
            kind==4?UIColor.systemGrayColor:rate==1000?UIColor.systemBlueColor:
            rate>1000?UIColor.systemOrangeColor:UIColor.systemPurpleColor;
        if (kind==5) {
            UIColor *tone=UIColor.secondaryLabelColor; [tone setStroke];
            UIBezierPath *gap=[UIBezierPath bezierPath]; CGFloat dash[]={2,3};
            [gap moveToPoint:CGPointMake(X,Y)]; [gap addLineToPoint:CGPointMake(U,V)];
            [gap setLineDash:dash count:2 phase:0]; gap.lineWidth=1.3; [gap stroke];
            [UIColor.systemBackgroundColor setFill];
            for (CGFloat point : {Y,V}) {
                UIBezierPath *dot=[UIBezierPath bezierPathWithOvalInRect:CGRectMake(X-2.5,point-2.5,5,5)];
                [dot fill]; [dot stroke];
            }
            continue;
        }
        if (kind==4) {
            long long wall=[e[6] longLongValue];
            if (wall<=0) {
                [color setFill];
                [[UIBezierPath bezierPathWithOvalInRect:CGRectMake(X-3,Y-3,6,6)] fill];
            } else {
                UIBezierPath *pause=[UIBezierPath bezierPath]; pause.lineWidth=2;
                [pause moveToPoint:CGPointMake(X,Y)];
                if (wall>=10000) {
                    CGFloat mid=(X+U)/2, w=MIN(8,(U-X)*.8);
                    [pause addLineToPoint:CGPointMake(mid-w/2,Y)];
                    [pause addQuadCurveToPoint:CGPointMake(mid,Y) controlPoint:CGPointMake(mid-w/4,Y-6)];
                    [pause addQuadCurveToPoint:CGPointMake(mid+w/2,Y) controlPoint:CGPointMake(mid+w/4,Y+6)];
                    caption(stamp(wall),mid,Y<CGRectGetMinY(plot)+15?Y+7:Y-15,color,YES);
                }
                [pause addLineToPoint:CGPointMake(U,Y)]; [color setStroke]; [pause stroke];
            }
            continue;
        }
        UIBezierPath *line=[UIBezierPath bezierPath];
        [line moveToPoint:CGPointMake(X,Y)]; [line addLineToPoint:CGPointMake(U,V)];
        line.lineCapStyle=kCGLineCapRound; line.lineWidth=kind==1?2.6:1.5;
        if (kind!=1) { CGFloat dash[]={3,3}; [line setLineDash:dash count:2 phase:0]; }
        [color setStroke]; [line stroke];
        if (kind==1 && U-X>=24) {
            caption([NSString stringWithFormat:@"%g×",rate/1000.0],(X+U)/2,(Y+V)/2-13,color,YES);
        } else if (kind==2 || kind==3) {
            CGFloat tail=kind==2?4:-4;
            UIBezierPath *arrow=[UIBezierPath bezierPath];
            [arrow moveToPoint:CGPointMake(U-3,V+tail)]; [arrow addLineToPoint:CGPointMake(U,V)];
            [arrow addLineToPoint:CGPointMake(U+3,V+tail)];
            arrow.lineWidth=1.5; [arrow stroke];
        }
    }
}
@end

@interface WLHistoryTrack : UIView
@property(nonatomic,copy) NSArray<NSArray *> *segments;
@property(nonatomic) long long axisMax;
@property(nonatomic,strong) UIColor *fillColor;
@property(nonatomic) long long maxRepeatCount;
@end
@implementation WLHistoryTrack
- (void)drawRect:(CGRect)rect {
    (void)rect;
    long long max=self.axisMax;
    CGFloat width=CGRectGetWidth(self.bounds),height=CGRectGetHeight(self.bounds);
    [(self.maxRepeatCount>=4 ? WLHistoryRepeatColor(0,self.maxRepeatCount) : UIColor.tertiarySystemFillColor) setFill];
    [[UIBezierPath bezierPathWithRoundedRect:self.bounds cornerRadius:4] fill];
    if (!max) return;
    for (NSArray *e in self.segments) {
        CGFloat start=[e[1] doubleValue]/max*width, end=[e[2] doubleValue]/max*width;
        [(self.maxRepeatCount ? WLHistoryRepeatColor([e[3] longLongValue],self.maxRepeatCount) : self.fillColor) setFill];
        if (self.maxRepeatCount>=4) UIRectFill(CGRectMake(start,0,end-start,height));
        else UIRectFill(CGRectMake(start,2,MIN(MAX(2,end-start),width-start),height-4));
    }
}
@end

// Same counting rule as the Web dashboard: merge overlapping samples within one
// forward pass, then count independent passes after a backwards seek or new session.
static NSArray<NSArray *> *WLHistoryPlayCounts(NSArray<NSDictionary *> *rows) {
    typedef std::pair<long long,long long> Span;
    std::map<long long,long long> changes;
    std::vector<Span> pass;
    auto finish=[&](){
        if (pass.empty()) return;
        std::sort(pass.begin(),pass.end());
        Span span=pass.front();
        for (const Span &next:pass) {
            if (next.first<=span.second) span.second=std::max(span.second,next.second);
            else { ++changes[span.first]; --changes[span.second]; span=next; }
        }
        ++changes[span.first]; --changes[span.second]; pass.clear();
    };
    for (NSDictionary *row in rows) {
        if (![row[@"events"] isKindOfClass:NSArray.class]) continue;
        for (id raw in row[@"events"]) {
            if (![raw isKindOfClass:NSArray.class] || [raw count]!=5) continue;
            NSArray *e=raw;
            if (![e[1] isKindOfClass:NSNumber.class] || ![e[2] isKindOfClass:NSNumber.class]) continue;
            long long a=[e[1] longLongValue], b=[e[2] longLongValue];
            if ([e[0] isEqual:@"seek"] && b<a) finish();
            if ([e[0] isEqual:@"watch"] && a>=0 && b>a) pass.push_back({a,b});
        }
        finish();
    }
    NSMutableArray *out=[NSMutableArray new];
    long long previous=0,n=0;
    for (const auto &boundary:changes) {
        if (n>0 && boundary.first>previous) [out addObject:@[@0,@(previous),@(boundary.first),@(n),@0]];
        previous=boundary.first; n+=boundary.second;
    }
    return out;
}
static void WLHistoryLane(UIStackView *content,NSString *name,NSArray<NSArray *> *segments,long long end,UIColor *color,long long maxRepeatCount) {
    UIStackView *row=[UIStackView new]; row.alignment=UIStackViewAlignmentCenter; row.spacing=8;
    UILabel *label=[UILabel new]; label.text=name; label.font=[UIFont preferredFontForTextStyle:UIFontTextStyleFootnote];
    label.adjustsFontForContentSizeCategory=YES; label.textColor=UIColor.labelColor; label.adjustsFontSizeToFitWidth=YES;
    [label.widthAnchor constraintEqualToConstant:68].active=YES;
    [row addArrangedSubview:label];
    WLHistoryTrack *track=[WLHistoryTrack new]; track.segments=segments; track.axisMax=end; track.fillColor=color; track.maxRepeatCount=maxRepeatCount; track.clipsToBounds=YES; track.layer.cornerRadius=4;
    track.opaque=NO; track.contentMode=UIViewContentModeRedraw; track.accessibilityElementsHidden=YES;
    [track.heightAnchor constraintEqualToConstant:12].active=YES;
    [row addArrangedSubview:track]; [content addArrangedSubview:row];
}
@interface WLSessionPicker : UITableViewController
@property(nonatomic,copy) NSArray<NSDictionary *> *rows;
@property(nonatomic,copy) NSString *selectedID;
@property(nonatomic,strong) NSDateFormatter *stamp;
@property(nonatomic,copy) void (^choose)(NSDictionary *);
@end
@implementation WLSessionPicker
- (void)viewDidLoad {
    [super viewDidLoad];
    self.title=@"視聴した回を選ぶ";
    self.stamp=[NSDateFormatter new];
    self.stamp.dateStyle=NSDateFormatterMediumStyle;
    self.stamp.timeStyle=NSDateFormatterMediumStyle;
    self.tableView.rowHeight=UITableViewAutomaticDimension;
    self.tableView.estimatedRowHeight=62;
}
- (NSInteger)tableView:(UITableView *)table numberOfRowsInSection:(NSInteger)section {
    (void)table; (void)section; return (NSInteger)self.rows.count;
}
- (UITableViewCell *)tableView:(UITableView *)table cellForRowAtIndexPath:(NSIndexPath *)indexPath {
    UITableViewCell *cell=[table dequeueReusableCellWithIdentifier:@"WatchLedgerSession"];
    if (!cell) cell=[[UITableViewCell alloc] initWithStyle:UITableViewCellStyleDefault reuseIdentifier:@"WatchLedgerSession"];
    NSDictionary *session=self.rows[indexPath.row];
    UIListContentConfiguration *c=[UIListContentConfiguration subtitleCellConfiguration];
    c.text=[self.stamp stringFromDate:WLHistoryDate(session)];
    long long wall=WLHistoryWall(session);
    c.secondaryText=[NSString stringWithFormat:@"%@ · %@",wall?WLHistoryTime(wall):@"開いただけ",WLHistorySurface(session)];
    c.textProperties.numberOfLines=2; c.secondaryTextProperties.numberOfLines=2;
    cell.contentConfiguration=c;
    cell.accessoryType=[self.selectedID isEqual:session[@"id"]]?UITableViewCellAccessoryCheckmark:UITableViewCellAccessoryNone;
    return cell;
}
- (void)tableView:(UITableView *)table didSelectRowAtIndexPath:(NSIndexPath *)indexPath {
    [table deselectRowAtIndexPath:indexPath animated:YES];
    NSDictionary *selected=self.rows[indexPath.row];
    void (^update)(NSDictionary *)=self.choose;
    [self.navigationController popViewControllerAnimated:NO];
    if (update) update(selected);
}
@end

@interface WLHistoryController : UITableViewController <UISearchResultsUpdating>
@property(nonatomic,copy) NSArray<NSArray<NSDictionary *> *> *days;
@property(nonatomic,copy) NSArray<NSString *> *dayTitles;
@property(nonatomic,copy) NSArray<NSDictionary *> *all;
@property(nonatomic,strong) UISearchController *search;
@property(nonatomic,strong) UISegmentedControl *filter;
@property(nonatomic,strong) NSMutableDictionary *remote;
@property(nonatomic,strong) NSURLSessionDataTask *cloudTask;
@property(nonatomic) NSUInteger cloudRun;
@property(nonatomic,copy) NSString *cloudStatus;
@property(nonatomic,strong) NSDateFormatter *dayFormat;
@property(nonatomic,strong) NSDateFormatter *clockFormat;
@end
@interface WLHistoryController ()
- (void)loadCloud:(NSString *)auth cursor:(NSDictionary *)cursor run:(NSUInteger)run page:(NSUInteger)page;
- (void)renderDetail:(UIViewController *)detail row:(NSDictionary *)row sessions:(NSArray<NSDictionary *> *)videoRows cumulative:(BOOL)cumulative;
@end
@implementation WLHistoryController
- (void)viewDidLoad {
    [super viewDidLoad];
    self.title=@"視聴ログ";
    self.view.backgroundColor=UIColor.systemBackgroundColor;
    self.remote=[NSMutableDictionary new];
    self.dayFormat=[NSDateFormatter new];
    self.dayFormat.dateStyle=NSDateFormatterMediumStyle;
    self.dayFormat.doesRelativeDateFormatting=YES;
    self.clockFormat=[NSDateFormatter new]; self.clockFormat.timeStyle=NSDateFormatterShortStyle;
    self.navigationItem.largeTitleDisplayMode=UINavigationItemLargeTitleDisplayModeNever;
    self.navigationItem.leftBarButtonItem=[[UIBarButtonItem alloc] initWithBarButtonSystemItem:UIBarButtonSystemItemClose
        target:self action:@selector(closeHistory)];
    self.navigationItem.rightBarButtonItem=[[UIBarButtonItem alloc] initWithImage:[UIImage systemImageNamed:@"ellipsis"]
        style:UIBarButtonItemStylePlain target:self action:@selector(options)];
    self.navigationItem.rightBarButtonItem.accessibilityLabel=@"視聴ログのその他の設定";
    self.search=[[UISearchController alloc] initWithSearchResultsController:nil];
    self.search.obscuresBackgroundDuringPresentation=NO;
    self.search.searchBar.placeholder=@"視聴ログを検索";
    self.search.searchResultsUpdater=self;
    self.navigationItem.searchController=self.search;
    self.navigationItem.hidesSearchBarWhenScrolling=NO;
    self.definesPresentationContext=YES;
    self.filter=[[UISegmentedControl alloc] initWithItems:@[@"すべて",@"通常動画",@"ショート",@"動画別"]];
    self.filter.selectedSegmentIndex=0;
    [self.filter addTarget:self action:@selector(updateRows) forControlEvents:UIControlEventValueChanged];
    UIView *header=[[UIView alloc] initWithFrame:CGRectMake(0,0,1,50)];
    self.filter.translatesAutoresizingMaskIntoConstraints=NO;
    [header addSubview:self.filter];
    [NSLayoutConstraint activateConstraints:@[
        [self.filter.leadingAnchor constraintEqualToAnchor:header.leadingAnchor constant:16],
        [self.filter.trailingAnchor constraintEqualToAnchor:header.trailingAnchor constant:-16],
        [self.filter.centerYAnchor constraintEqualToAnchor:header.centerYAnchor]]];
    self.tableView.tableHeaderView=header;
    self.tableView.rowHeight=UITableViewAutomaticDimension;
    self.tableView.estimatedRowHeight=74;
    self.tableView.keyboardDismissMode=UIScrollViewKeyboardDismissModeOnDrag;
    self.refreshControl=[UIRefreshControl new];
    [self.refreshControl addTarget:self action:@selector(reloadHistory) forControlEvents:UIControlEventValueChanged];
    [self reloadHistory];
}
- (void)dealloc { [_cloudTask cancel]; }
- (void)closeHistory {
    self.cloudRun++;
    [self.cloudTask cancel];
    [self dismissViewControllerAnimated:YES completion:nil];
}
- (void)reloadHistory {
    self.all=[WLHistoryMerge(WLHistorySnapshot(),self.remote).allValues sortedArrayUsingComparator:
        ^NSComparisonResult(NSDictionary *a,NSDictionary *b){
            NSComparisonResult c=[b[@"started"] compare:a[@"started"]];
            return c==NSOrderedSame ? [a[@"id"] compare:b[@"id"]] : c;
        }];
    [self updateRows];
    [self.refreshControl endRefreshing];
}
- (void)updateSearchResultsForSearchController:(UISearchController *)searchController {
    (void)searchController;
    [self updateRows];
}
- (void)updateRows {
    NSInteger filter=self.filter.selectedSegmentIndex;
    NSString *text=[self.search.searchBar.text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    NSMutableArray *days=[NSMutableArray new], *titles=[NSMutableArray new], *current=nil;
    NSDate *last=nil;
    NSCalendar *calendar=NSCalendar.currentCalendar;
    NSMutableSet *seen=[NSMutableSet new];
    for (NSDictionary *row in self.all) {
        if (filter==1 && ![row[@"surface"] isEqual:@"regular"]) continue;
        if (filter==2 && ![row[@"surface"] isEqual:@"shorts"]) continue;
        if (text.length && ![WLHistoryTitle(row) localizedStandardContainsString:text] &&
            ![WLHistoryChannel(row) localizedStandardContainsString:text] &&
            ![row[@"video"] localizedStandardContainsString:text]) continue;
        if (filter==3) {
            if ([seen containsObject:row[@"video"]]) continue;
            [seen addObject:row[@"video"]];
        }
        NSDate *day=filter==3?[NSDate dateWithTimeIntervalSince1970:0]:[calendar startOfDayForDate:WLHistoryDate(row)];
        if (![last isEqual:day]) {
            last=day;
            current=[NSMutableArray new]; [days addObject:current];
            [titles addObject:filter==3?@"動画ごとの履歴":[self.dayFormat stringFromDate:day]];
        }
        [current addObject:row];
    }
    self.days=days; self.dayTitles=titles;
    NSString *foot=self.cloudStatus ?: @"端末に残っている履歴を表示中";
    UILabel *note=[[UILabel alloc] initWithFrame:CGRectMake(0,0,self.tableView.bounds.size.width,0)];
    note.font=[UIFont preferredFontForTextStyle:UIFontTextStyleFootnote];
    note.adjustsFontForContentSizeCategory=YES; note.textColor=UIColor.secondaryLabelColor;
    note.textAlignment=NSTextAlignmentCenter; note.numberOfLines=0;
    note.text=[NSString stringWithFormat:@"%@%@",days.count?@"":[self.all count]?@"一致する履歴がありません。\n":@"まだ視聴ログがありません。\n",foot];
    CGFloat height=[note sizeThatFits:CGSizeMake(MAX(1,CGRectGetWidth(self.tableView.bounds)-32),CGFLOAT_MAX)].height+28;
    UIView *footer=[[UIView alloc] initWithFrame:CGRectMake(0,0,CGRectGetWidth(self.tableView.bounds),height)];
    note.frame=CGRectInset(footer.bounds,16,0);
    note.autoresizingMask=UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    [footer addSubview:note]; self.tableView.tableFooterView=footer;
    [self.tableView reloadData];
}
- (NSInteger)numberOfSectionsInTableView:(UITableView *)tableView { (void)tableView; return (NSInteger)self.days.count; }
- (NSInteger)tableView:(UITableView *)t numberOfRowsInSection:(NSInteger)section { (void)t; return (NSInteger)self.days[section].count; }
- (NSString *)tableView:(UITableView *)t titleForHeaderInSection:(NSInteger)section { (void)t; return self.dayTitles[section]; }
- (UITableViewCell *)tableView:(UITableView *)t cellForRowAtIndexPath:(NSIndexPath *)path {
    WLHistoryCell *cell=[t dequeueReusableCellWithIdentifier:@"HistoryRow"];
    if (!cell) cell=[[WLHistoryCell alloc] initWithStyle:UITableViewCellStyleDefault reuseIdentifier:@"HistoryRow"];
    NSDictionary *row=self.days[path.section][path.row];
    UIListContentConfiguration *c=[UIListContentConfiguration subtitleCellConfiguration];
    c.text=WLHistoryTitle(row); c.textProperties.numberOfLines=2;
    NSString *channel=WLHistoryChannel(row);
    long long wall=WLHistoryWall(row);
    c.secondaryText=[NSString stringWithFormat:@"%@%@ · %@ · %@", channel.length?[channel stringByAppendingString:@" · "]:@"",
         [self.clockFormat stringFromDate:WLHistoryDate(row)], wall?WLHistoryTime(wall):@"開いただけ", WLHistorySurface(row)];
    if (self.filter.selectedSegmentIndex==3) {
        long long total=0; NSUInteger count=0;
        for (NSDictionary *r in self.all) if ([r[@"video"] isEqual:row[@"video"]]) { total+=WLHistoryWall(r); count++; }
        c.secondaryText=[NSString stringWithFormat:@"%@%@ · %lu回の記録",channel.length?[channel stringByAppendingString:@" · "]:@"",
            WLHistoryTime(total),(unsigned long)count];
    }
    c.secondaryTextProperties.numberOfLines=2;
    c.secondaryTextProperties.color=UIColor.secondaryLabelColor;
    c.image=[UIImage systemImageNamed:[row[@"surface"] isEqual:@"shorts"]?@"rectangle.portrait":@"play.rectangle"];
    c.imageProperties.tintColor=UIColor.secondaryLabelColor;
    cell.contentConfiguration=c;
    cell.video=row[@"video"];
    UIImage *thumb=WLThumbsEnabled()?[WLThumbCache() objectForKey:cell.video]:nil;
    if (thumb) WLThumbPut(cell,thumb);
    cell.accessoryType=UITableViewCellAccessoryDisclosureIndicator;
    cell.accessibilityIdentifier=@"WatchLedgerHistoryRow";
    return cell;
}
- (void)tableView:(UITableView *)tableView willDisplayCell:(UITableViewCell *)tableCell forRowAtIndexPath:(NSIndexPath *)path {
    (void)tableView; (void)path;
    WLHistoryCell *cell=(WLHistoryCell *)tableCell;
    NSString *video=cell.video;
    __weak WLHistoryCell *weak=cell;
    if (WLThumbsEnabled()) cell.imageTask=WLThumbLoad(video,^(UIImage *image){
        WLHistoryCell *row=weak;
        if (row && [row.video isEqual:video]) WLThumbPut(row,image);
    });
}
- (void)tableView:(UITableView *)tableView didEndDisplayingCell:(UITableViewCell *)tableCell forRowAtIndexPath:(NSIndexPath *)path {
    (void)tableView; (void)path;
    WLHistoryCell *cell=(WLHistoryCell *)tableCell;
    [cell.imageTask cancel]; cell.imageTask=nil;
}
- (void)tableView:(UITableView *)t didSelectRowAtIndexPath:(NSIndexPath *)path {
    NSDictionary *row=self.days[path.section][path.row];
    [t deselectRowAtIndexPath:path animated:YES];
    NSMutableArray<NSDictionary *> *videoRows=[NSMutableArray new];
    for (NSDictionary *session in self.all) {
        if ([session[@"video"] isEqual:row[@"video"]]) [videoRows addObject:session];
    }
    UIViewController *detail=[UIViewController new];
    [self renderDetail:detail row:row sessions:[videoRows copy] cumulative:self.filter.selectedSegmentIndex==3];
    [self.navigationController pushViewController:detail animated:YES];
}
- (void)renderDetail:(UIViewController *)detail row:(NSDictionary *)row sessions:(NSArray<NSDictionary *> *)videoRows cumulative:(BOOL)cumulative {
    detail.title=@"動画の視聴ログ";
    // Keep the root stable when returning from the system navigation stack.
    for (UIView *child in [detail.view.subviews copy]) [child removeFromSuperview];
    detail.view.accessibilityIdentifier=cumulative?@"WatchLedgerCumulative":@"WatchLedgerSingle";
    detail.view.backgroundColor=UIColor.systemBackgroundColor;
    UIScrollView *scroll=[UIScrollView new]; scroll.translatesAutoresizingMaskIntoConstraints=NO;
    [detail.view addSubview:scroll];
    UIStackView *content=[UIStackView new]; content.axis=UILayoutConstraintAxisVertical;
    content.spacing=12; content.translatesAutoresizingMaskIntoConstraints=NO;
    [scroll addSubview:content];
    UILayoutGuide *safe=detail.view.safeAreaLayoutGuide, *g=scroll.contentLayoutGuide;
    [NSLayoutConstraint activateConstraints:@[
        [scroll.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor],[scroll.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor],
        [scroll.topAnchor constraintEqualToAnchor:safe.topAnchor],[scroll.bottomAnchor constraintEqualToAnchor:safe.bottomAnchor],
        [content.leadingAnchor constraintEqualToAnchor:g.leadingAnchor constant:16],[content.trailingAnchor constraintEqualToAnchor:g.trailingAnchor constant:-16],
        [content.topAnchor constraintEqualToAnchor:g.topAnchor constant:16],[content.bottomAnchor constraintEqualToAnchor:g.bottomAnchor constant:-24],
        [content.widthAnchor constraintEqualToAnchor:scroll.frameLayoutGuide.widthAnchor constant:-32]]];
    void (^line)(NSString *, UIFontTextStyle, UIColor *)=^(NSString *text,UIFontTextStyle style,UIColor *color) {
        UILabel *label=[UILabel new]; label.text=text; label.numberOfLines=0;
        label.font=[UIFont preferredFontForTextStyle:style]; label.adjustsFontForContentSizeCategory=YES; label.textColor=color;
        [content addArrangedSubview:label];
    };
    if (WLThumbsEnabled()) {
        UIImageView *cover=[[UIImageView alloc] initWithImage:nil]; cover.hidden=YES;
        cover.contentMode=UIViewContentModeScaleAspectFill; cover.clipsToBounds=YES; cover.layer.cornerRadius=8;
        [content addArrangedSubview:cover];
        NSLayoutConstraint *height=[cover.heightAnchor constraintEqualToAnchor:cover.widthAnchor multiplier:9.0/16.0];
        height.priority=999; height.active=YES;
        __weak UIImageView *weakCover=cover;
        WLThumbLoad(row[@"video"],^(UIImage *image){ weakCover.image=image; weakCover.hidden=NO; });
    }
    NSString *videoTitle=WLMetadataText(row[@"title"]), *channel=WLHistoryChannel(row);
    for (NSDictionary *session in videoRows) {
        if (!videoTitle.length) videoTitle=WLMetadataText(session[@"title"]);
        if (!channel.length) channel=WLHistoryChannel(session);
        if (videoTitle.length && channel.length) break;
    }
    line(videoTitle.length?videoTitle:row[@"video"],UIFontTextStyleTitle2,UIColor.labelColor);
    if (channel.length) line(channel,UIFontTextStyleSubheadline,UIColor.secondaryLabelColor);
    UISegmentedControl *mode=[[UISegmentedControl alloc] initWithItems:@[@"累計",@"1回ごと"]];
    mode.selectedSegmentIndex=cumulative?0:1;
    mode.accessibilityIdentifier=@"WatchLedgerDetailScope";
    __weak WLHistoryController *weakOwner=self;
    __weak UIViewController *weakDetail=detail;
    __weak UISegmentedControl *weakMode=mode;
    [mode addAction:[UIAction actionWithHandler:^(__unused UIAction *action){
        WLHistoryController *owner=weakOwner; UIViewController *page=weakDetail;
        UISegmentedControl *control=weakMode;
        if (owner && page && control) [owner renderDetail:page row:row sessions:videoRows cumulative:control.selectedSegmentIndex==0];
    }] forControlEvents:UIControlEventValueChanged];
    [content addArrangedSubview:mode];
    long long total=0;
    for (NSDictionary *session in videoRows) total+=WLHistoryWall(session);
    NSUInteger count=videoRows.count;
    NSArray *events=WLHistoryWatch(row);
    if (cumulative) {
        line([NSString stringWithFormat:@"実再生 %@ · %luセッション",WLHistoryTime(total),(unsigned long)count],
             UIFontTextStyleHeadline,UIColor.labelColor);
        line(@"この画面に読み込まれた履歴の合計",UIFontTextStyleFootnote,UIColor.secondaryLabelColor);
    } else {
        line([NSString stringWithFormat:@"%@ %@ · %@",[self.dayFormat stringFromDate:WLHistoryDate(row)],
              [self.clockFormat stringFromDate:WLHistoryDate(row)],WLHistorySurface(row)],UIFontTextStyleSubheadline,UIColor.secondaryLabelColor);
        line(events.count?[NSString stringWithFormat:@"この回の実再生 %@",WLHistoryTime(WLHistoryWall(row))]:@"この回は開いただけ",
             UIFontTextStyleHeadline,UIColor.labelColor);
    }
    if (count>1) {
        UIButtonConfiguration *cfg=[UIButtonConfiguration tintedButtonConfiguration];
        cfg.title=@"視聴した回を選ぶ";
        cfg.image=[UIImage systemImageNamed:@"clock"];
        cfg.imagePadding=8;
        UIButton *choose=[UIButton buttonWithConfiguration:cfg primaryAction:[UIAction actionWithHandler:^(__unused UIAction *action){
            WLHistoryController *owner=weakOwner; UIViewController *page=weakDetail;
            if (!owner || !page) return;
            WLSessionPicker *picker=[[WLSessionPicker alloc] initWithStyle:UITableViewStylePlain];
            picker.rows=videoRows;
            picker.selectedID=row[@"id"];
            picker.choose=^(NSDictionary *session){
                WLHistoryController *target=weakOwner; UIViewController *current=weakDetail;
                if (target && current) [target renderDetail:current row:session sessions:videoRows cumulative:NO];
            };
            [page.navigationController pushViewController:picker animated:YES];
        }]];
        choose.accessibilityIdentifier=@"WatchLedgerChooseSession";
        [content addArrangedSubview:choose];
    }
    if (cumulative?total>0:events.count>0) {
        long long end=0;
        for (NSArray *e in events) end=MAX(end,[e[2] longLongValue]);
        NSArray *graphRows=cumulative?videoRows:@[row];
        NSMutableDictionary<NSNumber *,NSMutableArray *> *lanes=[NSMutableDictionary new];
        for (NSDictionary *session in graphRows) for (NSArray *e in WLHistoryWatch(session)) {
            end=MAX(end,[e[2] longLongValue]);
            NSNumber *key=e[3];
            if (!lanes[key]) lanes[key]=[NSMutableArray new];
            [lanes[key] addObject:e];
        }
        if (!cumulative) {
            line(@"視聴軌跡",UIFontTextStyleHeadline,UIColor.labelColor);
            line(@"青：等速　橙：倍速　紫：低速　緑：スキップ　桃：巻き戻し　灰：一時停止",
                UIFontTextStyleFootnote,UIColor.secondaryLabelColor);
            WLPlaybackTrajectory *graph=[WLPlaybackTrajectory new];
            graph.backgroundColor=UIColor.clearColor; graph.opaque=NO; graph.contentMode=UIViewContentModeRedraw;
            graph.events=row[@"events"]; graph.accessibilityIdentifier=@"WatchLedgerTrajectory";
            graph.isAccessibilityElement=YES; graph.accessibilityTraits=UIAccessibilityTraitImage;
            graph.accessibilityLabel=@"視聴軌跡。横軸は再生した時間、縦軸は動画内の位置。";
            [graph.heightAnchor constraintEqualToConstant:222].active=YES;
            [content addArrangedSubview:graph];
            line(@"10秒以上の停止は波線で省略します。長さが不明な停止は点。白抜きの点は記録が途切れた区間です。",
                UIFontTextStyleFootnote,UIColor.secondaryLabelColor);
        } else {
            line(cumulative?@"動画内の位置・累計":@"動画内の位置・この回",
                UIFontTextStyleHeadline,UIColor.labelColor);
            NSArray *plays=WLHistoryPlayCounts(graphRows);
            NSMutableArray *repeat=[NSMutableArray new];
            long long maxRepeat=0;
            for (NSArray *span in plays) {
                long long n=[span[3] longLongValue];
                maxRepeat=MAX(maxRepeat,n);
                if (n>=2) [repeat addObject:span];
            }
            if (repeat.count) {
                BOOL dynamic=maxRepeat>=4;
                WLHistoryLane(content,dynamic?@"再生回数":@"見直し",dynamic?plays:repeat,end,nil,maxRepeat);
                UIStackView *key=[UIStackView new]; key.spacing=12;
                NSArray<NSNumber *> *ticks=dynamic ? @[@0,@1,@((maxRepeat+1)/2),@(maxRepeat)] :
                    (maxRepeat==3 ? @[@2,@3] : @[@2]);
                for (NSNumber *tick in ticks) {
                    long long n=tick.longLongValue;
                    NSString *labelText=[NSString stringWithFormat:@"%lld回",n];
                    UIStackView *entry=[UIStackView new]; entry.spacing=5; entry.alignment=UIStackViewAlignmentCenter;
                    UIView *swatch=[UIView new]; swatch.backgroundColor=WLHistoryRepeatColor(n,maxRepeat);
                    swatch.layer.cornerRadius=2;
                    [swatch.widthAnchor constraintEqualToConstant:10].active=YES;
                    [swatch.heightAnchor constraintEqualToConstant:10].active=YES;
                    UILabel *label=[UILabel new]; label.text=labelText; label.font=[UIFont preferredFontForTextStyle:UIFontTextStyleFootnote];
                    label.textColor=UIColor.secondaryLabelColor;
                    [entry addArrangedSubview:swatch]; [entry addArrangedSubview:label]; [key addArrangedSubview:entry];
                }
                [key addArrangedSubview:[UIView new]];
                [content addArrangedSubview:key];
                if (dynamic) line([NSString stringWithFormat:@"最多%lld回。色相は1回ごとに変わります。",maxRepeat],
                    UIFontTextStyleFootnote,UIColor.secondaryLabelColor);
            }
            for (NSNumber *rate in [lanes.allKeys sortedArrayUsingSelector:@selector(compare:)])
                WLHistoryLane(content,[NSString stringWithFormat:@"%g×",rate.doubleValue/1000.0],lanes[rate],end,WLHistoryRate(rate.intValue),0);
            UIStackView *axis=[UIStackView new]; axis.distribution=UIStackViewDistributionEqualSpacing;
            for (NSString *time in @[@"0秒",WLHistoryTime(end/2),WLHistoryTime(end)]) {
                UILabel *label=[UILabel new]; label.text=time; label.font=[UIFont preferredFontForTextStyle:UIFontTextStyleFootnote];
                label.textColor=UIColor.secondaryLabelColor; [axis addArrangedSubview:label];
            }
            UIStackView *inset=[UIStackView new]; UIView *spacer=[UIView new]; [spacer.widthAnchor constraintEqualToConstant:76].active=YES;
            [inset addArrangedSubview:spacer]; [inset addArrangedSubview:axis]; [content addArrangedSubview:inset];
            line(@"横軸は動画内の位置です。右端は記録がある位置まで。",UIFontTextStyleFootnote,UIColor.secondaryLabelColor);
            NSUInteger repeatsShown=0;
            for (NSArray *span in repeat) {
                if (repeatsShown++>=8) { line(@"残りの見直し区間は省略しています。",UIFontTextStyleFootnote,UIColor.secondaryLabelColor); break; }
                line([NSString stringWithFormat:@"%@ 〜 %@  ·  %@回",
                    WLHistoryTime([span[1] longLongValue]),WLHistoryTime([span[2] longLongValue]),span[3]],
                    UIFontTextStyleSubheadline,UIColor.labelColor);
            }
        }
        if (!cumulative && events.count) line(@"再生区間",UIFontTextStyleHeadline,UIColor.labelColor);
        NSUInteger n=0;
        for (NSArray *e in (cumulative?@[]:events)) {
            if (n++>=60) { line(@"残りの再生区間はこの画面では省略しています。",UIFontTextStyleFootnote,UIColor.secondaryLabelColor); break; }
            line([NSString stringWithFormat:@"%@ 〜 %@　%g×",WLHistoryTime([e[1] longLongValue]),
                WLHistoryTime([e[2] longLongValue]),[e[3] doubleValue]/1000.0],UIFontTextStyleSubheadline,UIColor.labelColor);
        }
    }
    NSUInteger seeks=0;
    for (id raw in (cumulative?@[]:row[@"events"])) {
        if (![raw isKindOfClass:NSArray.class] || [raw count]!=5) continue;
        NSArray *e=raw;
        if (![e[0] isEqual:@"seek"] || ![e[1] isKindOfClass:NSNumber.class] || ![e[2] isKindOfClass:NSNumber.class]) continue;
        if (seeks++==0) line(@"スキップ・巻き戻し",UIFontTextStyleHeadline,UIColor.labelColor);
        if (seeks>30) { line(@"残りの移動は省略しています。",UIFontTextStyleFootnote,UIColor.secondaryLabelColor); break; }
        line([NSString stringWithFormat:@"%@ → %@",WLHistoryTime([e[1] longLongValue]),WLHistoryTime([e[2] longLongValue])],
            UIFontTextStyleSubheadline,UIColor.labelColor);
    }
}
- (void)options {
    UIAlertController *a=[UIAlertController alertControllerWithTitle:@"視聴ログ" message:nil preferredStyle:UIAlertControllerStyleActionSheet];
    if (WLURL(WLEndpoint)) {
        [a addAction:[UIAlertAction actionWithTitle:@"クラウドの履歴も表示" style:UIAlertActionStyleDefault
            handler:^(__unused UIAlertAction *action){ [self cloudLogin]; }]];
    }
    if (self.remote.count || self.cloudTask) {
        [a addAction:[UIAlertAction actionWithTitle:@"端末の履歴だけ表示" style:UIAlertActionStyleDefault
            handler:^(__unused UIAlertAction *action){ self.cloudRun++; [self.cloudTask cancel]; self.cloudTask=nil; [self.remote removeAllObjects]; self.cloudStatus=nil; [self reloadHistory]; }]];
    }
    [a addAction:[UIAlertAction actionWithTitle:WLThumbsEnabled()?@"サムネイルを隠す":@"サムネイルを表示"
        style:UIAlertActionStyleDefault handler:^(__unused UIAlertAction *action){
            BOOL on=!WLThumbsEnabled();
            [NSUserDefaults.standardUserDefaults setBool:on forKey:WLThumbKey];
            if (!on) [WLThumbCache() removeAllObjects];
            [self updateRows];
        }]];
    [a addAction:[UIAlertAction actionWithTitle:@"同期とバックアップ設定" style:UIAlertActionStyleDefault
        handler:^(__unused UIAlertAction *action){ WLConfigure(self); }]];
    [a addAction:[UIAlertAction actionWithTitle:@"キャンセル" style:UIAlertActionStyleCancel handler:nil]];
    a.popoverPresentationController.barButtonItem=self.navigationItem.rightBarButtonItem;
    [self presentViewController:a animated:YES completion:nil];
}
- (void)cloudLogin {
    UIAlertController *a=[UIAlertController alertControllerWithTitle:@"クラウドの履歴"
        message:[NSString stringWithFormat:@"%@ の閲覧パスワードを使います。入力したパスワードや取得履歴はこのアプリに保存しません。", WLURL(WLEndpoint).host ?: @"設定済みのサーバー"]
        preferredStyle:UIAlertControllerStyleAlert];
    [a addTextFieldWithConfigurationHandler:^(UITextField *field){
        field.placeholder=@"ユーザー名"; field.text=@"owner"; field.autocapitalizationType=UITextAutocapitalizationTypeNone;
        field.autocorrectionType=UITextAutocorrectionTypeNo; field.textContentType=UITextContentTypeUsername;
    }];
    [a addTextFieldWithConfigurationHandler:^(UITextField *field){
        field.placeholder=@"閲覧パスワード"; field.secureTextEntry=YES; field.textContentType=UITextContentTypePassword;
    }];
    __weak UIAlertController *weak=a;
    [a addAction:[UIAlertAction actionWithTitle:@"読み込む" style:UIAlertActionStyleDefault
        handler:^(__unused UIAlertAction *action){
        NSString *user=weak.textFields.firstObject.text, *password=weak.textFields.lastObject.text;
        weak.textFields.lastObject.text=nil;
        if (!user.length || !password.length || [user containsString:@":"] || user.length>128 || password.length>256) return;
        NSString *pair=[NSString stringWithFormat:@"%@:%@",user,password];
        NSString *token=[[pair dataUsingEncoding:NSUTF8StringEncoding] base64EncodedStringWithOptions:0];
        [self.cloudTask cancel]; [self.remote removeAllObjects]; self.cloudTask=nil;
        self.cloudStatus=@"クラウドから読み込み中…"; [self reloadHistory];
        [self loadCloud:[@"Basic " stringByAppendingString:token] cursor:nil run:++self.cloudRun page:1];
    }]];
    [a addAction:[UIAlertAction actionWithTitle:@"キャンセル" style:UIAlertActionStyleCancel handler:nil]];
    [self presentViewController:a animated:YES completion:nil];
}
- (void)loadCloud:(NSString *)auth cursor:(NSDictionary *)cursor run:(NSUInteger)run page:(NSUInteger)page {
    NSURL *target=WLURL(WLEndpoint);
    if (!target || run!=self.cloudRun) return;
    NSURLComponents *u=[NSURLComponents componentsWithURL:target resolvingAgainstBaseURL:NO];
    u.path=@"/api/v1/backup";
    NSMutableArray *q=[NSMutableArray arrayWithObject:[NSURLQueryItem queryItemWithName:@"limit" value:@"25"]];
    if (cursor) {
        [q addObject:[NSURLQueryItem queryItemWithName:@"after" value:[cursor[@"after"] stringValue]]];
        [q addObject:[NSURLQueryItem queryItemWithName:@"id" value:cursor[@"id"]]];
    }
    u.queryItems=q;
    NSMutableURLRequest *request=[NSMutableURLRequest requestWithURL:u.URL];
    request.HTTPShouldHandleCookies=NO;
    [request setValue:auth forHTTPHeaderField:@"Authorization"];
    __weak WLHistoryController *weak=self;
    self.cloudTask=[WLNetwork() dataTaskWithRequest:request completionHandler:^(NSData *data,NSURLResponse *response,NSError *error){
        NSInteger status=[response isKindOfClass:NSHTTPURLResponse.class]?[(NSHTTPURLResponse *)response statusCode]:0;
        id json=!error && status==200 && data.length<=4000000 ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nullptr] : nil;
        dispatch_async(dispatch_get_main_queue(),^{
            WLHistoryController *owner=weak;
            if (!owner || owner.cloudRun!=run) return;
            owner.cloudTask=nil;
            if (![target isEqual:WLURL(WLEndpoint)]) {
                [owner.remote removeAllObjects]; owner.cloudStatus=nil; [owner reloadHistory]; return;
            }
            if (![json isKindOfClass:NSDictionary.class] || ![json[@"version"] isEqual:@1] ||
                ![json[@"sessions"] isKindOfClass:NSArray.class] || [json[@"sessions"] count]>25) {
                owner.cloudStatus=status==401?@"閲覧用のユーザー名とパスワードを確認してください。":@"クラウドの読み込みに失敗しました（未取得分あり）。";
                [owner reloadHistory]; return;
            }
            for (id row in json[@"sessions"]) if (WLHistoryRemoteRow(row)) owner.remote[row[@"id"]]=row;
            id next=json[@"next"];
            if ([next isKindOfClass:NSDictionary.class] && [next[@"after"] isKindOfClass:NSNumber.class] &&
                WLMatches(next[@"id"],@"\\A[0-9a-fA-F-]{36}\\z") && (![cursor isEqual:next]) &&
                [next[@"after"] doubleValue]>=[cursor[@"after"] doubleValue] && [next[@"after"] doubleValue]<=4102444800000.0 &&
                page<20) {
                [owner loadCloud:auth cursor:next run:run page:page+1]; return;
            }
            owner.cloudStatus=next && next!=NSNull.null?@"クラウドは古い順に最大500件。残りはWeb版で確認してください。":
                [NSString stringWithFormat:@"端末の履歴 ＋ クラウド %lu件",(unsigned long)owner.remote.count];
            [owner reloadHistory];
        });
    }];
    [self.cloudTask resume];
}
@end
void WLShowHistory(UIViewController *presenter) {
    if (!presenter.viewIfLoaded.window || presenter.presentedViewController) return;
    WLInit();
    WLHistoryController *history=[[WLHistoryController alloc] initWithStyle:UITableViewStylePlain];
    UINavigationController *navigation=[[UINavigationController alloc] initWithRootViewController:history];
    navigation.modalPresentationStyle=UIModalPresentationFullScreen;
    navigation.view.tintColor=UIColor.labelColor;
    [presenter presentViewController:navigation animated:YES completion:nil];
}
