// Included by WatchLedger.mm; all store access below is on the main thread.
static NSDictionary *WLHistorySnapshot() {
    NSMutableDictionary *result = [WLArchive mutableCopy] ?: [NSMutableDictionary new];
    [result addEntriesFromDictionary:WLQueue ?: @{}];
    if (WLCurrent && WLEvents) {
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
@interface WLHistoryTrack : UIView
@property(nonatomic,copy) NSArray<NSArray *> *segments;
@end
@implementation WLHistoryTrack
- (void)drawRect:(CGRect)rect {
    (void)rect;
    long long max=0;
    for (NSArray *e in self.segments) if ([e[2] longLongValue]>max) max=[e[2] longLongValue];
    CGFloat width=CGRectGetWidth(self.bounds),height=CGRectGetHeight(self.bounds);
    [UIColor.tertiarySystemFillColor setFill];
    [[UIBezierPath bezierPathWithRoundedRect:self.bounds cornerRadius:4] fill];
    if (!max) return;
    for (NSArray *e in self.segments) {
        CGFloat start=[e[1] doubleValue]/max*width, end=[e[2] doubleValue]/max*width;
        [WLHistoryRate([e[3] intValue]) setFill];
        UIRectFill(CGRectMake(start,2,MIN(MAX(2,end-start),width-start),height-4));
    }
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
    self.filter=[[UISegmentedControl alloc] initWithItems:@[@"すべて",@"通常動画",@"ショート"]];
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
    for (NSDictionary *row in self.all) {
        if (filter==1 && ![row[@"surface"] isEqual:@"regular"]) continue;
        if (filter==2 && ![row[@"surface"] isEqual:@"shorts"]) continue;
        if (text.length && ![WLHistoryTitle(row) localizedStandardContainsString:text] &&
            ![WLHistoryChannel(row) localizedStandardContainsString:text] &&
            ![row[@"video"] localizedStandardContainsString:text]) continue;
        NSDate *day=[calendar startOfDayForDate:WLHistoryDate(row)];
        if (![last isEqual:day]) {
            last=day;
            current=[NSMutableArray new]; [days addObject:current];
            [titles addObject:[self.dayFormat stringFromDate:day]];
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
    UITableViewCell *cell=[t dequeueReusableCellWithIdentifier:@"HistoryRow"];
    if (!cell) cell=[[UITableViewCell alloc] initWithStyle:UITableViewCellStyleDefault reuseIdentifier:@"HistoryRow"];
    NSDictionary *row=self.days[path.section][path.row];
    UIListContentConfiguration *c=[UIListContentConfiguration subtitleCellConfiguration];
    c.text=WLHistoryTitle(row); c.textProperties.numberOfLines=2;
    NSString *channel=WLHistoryChannel(row);
    long long wall=WLHistoryWall(row);
    c.secondaryText=[NSString stringWithFormat:@"%@%@ · %@ · %@", channel.length?[channel stringByAppendingString:@" · "]:@"",
         [self.clockFormat stringFromDate:WLHistoryDate(row)], wall?WLHistoryTime(wall):@"開いただけ", WLHistorySurface(row)];
    c.secondaryTextProperties.numberOfLines=2;
    c.secondaryTextProperties.color=UIColor.secondaryLabelColor;
    c.image=[UIImage systemImageNamed:[row[@"surface"] isEqual:@"shorts"]?@"rectangle.portrait":@"play.rectangle"];
    c.imageProperties.tintColor=UIColor.secondaryLabelColor;
    cell.contentConfiguration=c;
    cell.accessoryType=UITableViewCellAccessoryDisclosureIndicator;
    cell.accessibilityIdentifier=@"WatchLedgerHistoryRow";
    return cell;
}
- (void)tableView:(UITableView *)t didSelectRowAtIndexPath:(NSIndexPath *)path {
    NSDictionary *row=self.days[path.section][path.row];
    [t deselectRowAtIndexPath:path animated:YES];
    UIViewController *detail=[UIViewController new]; detail.title=@"視聴の詳細";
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
    line(WLHistoryTitle(row),UIFontTextStyleTitle2,UIColor.labelColor);
    NSString *channel=WLHistoryChannel(row);
    if (channel.length) line(channel,UIFontTextStyleSubheadline,UIColor.secondaryLabelColor);
    long long total=0;
    NSUInteger count=0;
    for (NSDictionary *r in self.all) if ([r[@"video"] isEqual:row[@"video"]]) { total+=WLHistoryWall(r); count++; }
    line([NSString stringWithFormat:@"累計 %@ · %luセッション",WLHistoryTime(total),(unsigned long)count],
         UIFontTextStyleHeadline,UIColor.labelColor);
    line([NSString stringWithFormat:@"%@ %@ · %@",[self.dayFormat stringFromDate:WLHistoryDate(row)],
          [self.clockFormat stringFromDate:WLHistoryDate(row)],WLHistorySurface(row)],UIFontTextStyleSubheadline,UIColor.secondaryLabelColor);
    NSArray *events=WLHistoryWatch(row);
    line(events.count?[NSString stringWithFormat:@"この回の実再生 %@",WLHistoryTime(WLHistoryWall(row))]:@"この回は開いただけ",
         UIFontTextStyleHeadline,UIColor.labelColor);
    if (events.count) {
        long long end=0;
        for (NSArray *e in events) end=MAX(end,[e[2] longLongValue]);
        WLHistoryTrack *track=[WLHistoryTrack new]; track.segments=events; track.opaque=NO;
        track.accessibilityElementsHidden=YES; track.contentMode=UIViewContentModeRedraw;
        [track.heightAnchor constraintEqualToConstant:12].active=YES;
        [content addArrangedSubview:track];
        line([NSString stringWithFormat:@"0秒 〜 %@（記録がある位置まで）",WLHistoryTime(end)],UIFontTextStyleFootnote,UIColor.secondaryLabelColor);
        line(@"青：等速未満　灰：1×　橙：1×超　赤：2×以上",UIFontTextStyleFootnote,UIColor.secondaryLabelColor);
        line(@"重なる区間の色は最後に再生した速度です。",UIFontTextStyleFootnote,UIColor.secondaryLabelColor);
        NSUInteger n=0;
        for (NSArray *e in events) {
            if (n++>=60) { line(@"残りの再生区間はこの画面では省略しています。",UIFontTextStyleFootnote,UIColor.secondaryLabelColor); break; }
            line([NSString stringWithFormat:@"%@ 〜 %@　%g×",WLHistoryTime([e[1] longLongValue]),
                WLHistoryTime([e[2] longLongValue]),[e[3] doubleValue]/1000.0],UIFontTextStyleSubheadline,UIColor.labelColor);
        }
    }
    NSUInteger seeks=0;
    for (id raw in row[@"events"]) {
        if (![raw isKindOfClass:NSArray.class] || [raw count]!=5) continue;
        NSArray *e=raw;
        if (![e[0] isEqual:@"seek"] || ![e[1] isKindOfClass:NSNumber.class] || ![e[2] isKindOfClass:NSNumber.class]) continue;
        if (seeks++==0) line(@"スキップ・巻き戻し",UIFontTextStyleHeadline,UIColor.labelColor);
        if (seeks>30) { line(@"残りの移動は省略しています。",UIFontTextStyleFootnote,UIColor.secondaryLabelColor); break; }
        line([NSString stringWithFormat:@"%@ → %@",WLHistoryTime([e[1] longLongValue]),WLHistoryTime([e[2] longLongValue])],
            UIFontTextStyleSubheadline,UIColor.labelColor);
    }
    [self.navigationController pushViewController:detail animated:YES];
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
