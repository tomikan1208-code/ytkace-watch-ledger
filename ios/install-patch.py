#!/usr/bin/env python3
"""Apply the small YTKACE wiring patch. Dry-run first; never blindly rewrite upgraded upstream."""
import argparse
from pathlib import Path

BASE = "1ebee15f5f7dc6db58d2de3f93fdf2f1de16c813"
parser = argparse.ArgumentParser()
parser.add_argument("checkout", type=Path)
parser.add_argument("--apply", action="store_true")
args = parser.parse_args()
root = args.checkout.resolve()
src = Path(__file__).resolve().parent
edits = {
    "Makefile": [("YTKACE_FILES = ", "YTKACE_FILES = "),
                 ("\tTweak/Entry.mm ", "\tTweak/PrivateWatchLedger/WatchLedger.mm \\\n\tTweak/Entry.mm ")],
    "Tweak/Entry.mm": [('#import "YTKACE.h"', '#import "YTKACE.h"\n#import "PrivateWatchLedger/WatchLedger.h"'),
                      ('        YTKACEInstallModules();','        YTKACEInstallModules();\n        WLStart();')],
    "Tweak/Features/SponsorBlock/SponsorHooks.mm": [
        ('static void YTKACEDidActivateVideo(id receiver,','static void YTKACEDidActivateVideo(id receiver,'),
        ('    YTKACELastPlayerController = receiver;\n\n    if (!YTKACESponsorBlockEnabled()) {',
         '''    YTKACELastPlayerController = receiver;
    WLActivate(receiver, YTKACEVideoIDFromObject(video) ?:
               YTKACEVideoIDFromObject(playbackData) ?: YTKACEVideoIDFromObject(receiver),
               video, playbackData, YTKACECachedPlayerResponse);

    if (!YTKACESponsorBlockEnabled()) {''')],
    "Tweak/Settings/NativeSettingsEntry.mm": [
        ('#import "YTKACERootOptionsController.h"',
         '#import "YTKACERootOptionsController.h"\n#import "../PrivateWatchLedger/WatchLedger.h"'),
        ('        @{@"kind": @"search"},\n',
         '        @{@"kind": @"search"},\n        @{@"kind": @"watch-ledger"},\n'),
        ('static id YTKACENativeSearchRow(id settingsController) {',
         '''static id YTKACENativeWatchLedgerRow(id settingsController) {
    Class itemClass = NSClassFromString(@"YTSettingsSectionItem");
    SEL plain = NSSelectorFromString(
        @"itemWithTitle:accessibilityIdentifier:detailTextBlock:selectBlock:");
    if (itemClass == Nil || ![itemClass respondsToSelector:plain]) return nil;

    __weak id weakController = settingsController;
    BOOL (^select)(id, NSUInteger) = ^BOOL(id cell, __unused NSUInteger index) {
        UIResponder *source = [cell isKindOfClass:UIResponder.class] ? cell : nil;
        while (source != nil && ![source isKindOfClass:UIViewController.class]) {
            source = source.nextResponder;
        }
        id candidate = source ?: weakController;
        if (![candidate isKindOfClass:UIViewController.class]) return NO;
        UIViewController *presenter = (UIViewController *)candidate;
        if (presenter.viewIfLoaded.window == nil || presenter.presentedViewController != nil) return NO;
        WLShowHistory(presenter);
        return YES;
    };
    return ((id (*)(id, SEL, id, id, id, id))objc_msgSend)(
        itemClass, plain, @"視聴ログ", @"PrivateWatchLedgerSettingsItem", nil, [select copy]);
}

static id YTKACENativeSearchRow(id settingsController) {'''),
        ('            item = YTKACENativeSearchRow(settingsController);\n',
         '''            item = YTKACENativeSearchRow(settingsController);
        } else if ([kind isEqualToString:@"watch-ledger"]) {
            item = YTKACENativeWatchLedgerRow(settingsController);
'''),
    ],
    "Tweak/Settings/YTKACERootOptionsController.mm": [
        ('#import "YTKACERootOptionsController.h"',
         '#import "YTKACERootOptionsController.h"\n#import "../PrivateWatchLedger/WatchLedger.h"'),
        ('    return 2;\n}\n\n- (NSString *)tableView:',
         '    return 3;\n}\n\n- (NSString *)tableView:'),
        ('    if (indexPath.row == 1) {\n        UITableViewCell *cell',
         '''    if (indexPath.row == 2) {
        UITableViewCell *cell = [self baseCellForTableView:tableView style:UITableViewCellStyleSubtitle];
        cell.textLabel.text = @"視聴ログ";
        cell.detailTextLabel.text = @"履歴と再生の詳細";
        cell.imageView.image = [UIImage systemImageNamed:@"clock.arrow.circlepath"];
        cell.accessoryType = UITableViewCellAccessoryDisclosureIndicator;
        cell.selectionStyle = UITableViewCellSelectionStyleDefault;
        return cell;
    }
    if (indexPath.row == 1) {
        UITableViewCell *cell'''),
        ('''    if (indexPath.section >= (NSInteger)menu.count) {
        if (indexPath.row != 0) return;''',
         '''    if (indexPath.section >= (NSInteger)menu.count) {
        if (indexPath.row == 2) { WLShowHistory(self); return; }
        if (indexPath.row != 0) return;''')],
}
output = {}
for name, replacements in edits.items():
    file = root / name
    content = original = file.read_text()
    if name.endswith("SponsorHooks.mm"):
        content = ('#import "../../PrivateWatchLedger/WatchLedger.h"\n'
                   '#import "../Downloads/SABRDownloader.h"\n' + content)
    if "PrivateWatchLedger/WatchLedger" in original or "WLActivate(receiver" in original:
        parser.error(f"already patched: {name}")
    for old, new in replacements:
        if content.count(old) != 1:
            parser.error(f"upstream changed: {name} (base {BASE}); no files written")
        content = content.replace(old, new, 1)
    output[file] = content
dest = root / "Tweak/PrivateWatchLedger"
if dest.exists():
    parser.error(f"output already exists: {dest}")
for name in ("WatchLedger.h", "WatchLedger.mm", "WatchMath.h", "RetentionPolicy.h", "WatchHistory.inc"):
    output[dest / name] = (src / name).read_text()
if args.apply:
    dest.mkdir()
    for path, contents in output.items():
        path.write_text(contents)
print(f"{'Applied' if args.apply else 'Dry run OK'}: {len(output)} files; reference {BASE}")
