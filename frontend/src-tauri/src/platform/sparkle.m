#import <Cocoa/Cocoa.h>
#import <Sparkle/Sparkle.h>

// Loaded by the Rust shell from the signed app bundle on the main thread.
typedef bool (*PrepareRelaunch)(void);
typedef void (*RestoreService)(void);
@interface LRUpdateDelegate : NSObject <SPUUpdaterDelegate>
@property(copy) NSString *feed;
@property(assign) PrepareRelaunch prepare;
@property(assign) RestoreService restore;
@property(strong) dispatch_queue_t worker;
@property NSUInteger generation;
@end

@implementation LRUpdateDelegate
- (NSString *)feedURLStringForUpdater:(SPUUpdater *)updater { return self.feed; }

// GitHub redirects the feed to an asset host. Keep its DMG on the versioned release URL.
- (void)updater:(SPUUpdater *)updater willDownloadUpdate:(SUAppcastItem *)item
        withRequest:(NSMutableURLRequest *)request {
    NSURL *feed = [NSURL URLWithString:self.feed];
    if ([feed.host isEqualToString:@"github.com"]) {
        request.URL = [[feed URLByDeletingLastPathComponent] URLByAppendingPathComponent:item.fileURL.lastPathComponent];
    }
}

- (void)waitForIdle:(NSUInteger)generation install:(void (^)(void))install {
    if (generation != self.generation) return;
    dispatch_async(self.worker, ^{
        BOOL ready = self.prepare();
        dispatch_async(dispatch_get_main_queue(), ^{
            if (generation != self.generation) return;
            if (ready) {
                install();
            } else {
                dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
                    [self waitForIdle:generation install:install];
                });
            }
        });
    });
}

- (BOOL)updater:(SPUUpdater *)updater shouldPostponeRelaunchForUpdate:(SUAppcastItem *)item
        untilInvokingBlock:(void (^)(void))install {
    [self waitForIdle:++self.generation install:install];
    return YES;
}

- (void)updater:(SPUUpdater *)updater didFinishUpdateCycleForUpdateCheck:(SPUUpdateCheck)check error:(NSError *)error {
    self.generation++;
    if (error) dispatch_async(self.worker, ^{ self.restore(); });
}
@end

// Returns an owned UTF-8 error (free in the caller), or NULL on success.
char *lr_start_sparkle(const char *feedURL, PrepareRelaunch prepare, RestoreService restore) {
    static SPUStandardUpdaterController *controller;
    static LRUpdateDelegate *delegate;
    if (!controller) {
        delegate = [LRUpdateDelegate new];
        delegate.feed = [NSString stringWithUTF8String:feedURL];
        delegate.prepare = prepare;
        delegate.restore = restore;
        delegate.worker = dispatch_queue_create("com.live-recorder.update", DISPATCH_QUEUE_SERIAL);
        controller = [[SPUStandardUpdaterController alloc] initWithStartingUpdater:NO
            updaterDelegate:delegate userDriverDelegate:nil];
        NSError *error = nil;
        if (![controller.updater startUpdater:&error]) {
            controller = nil;
            return strdup(error.localizedDescription.UTF8String ?: "更新器启动失败");
        }
    }
    if (!controller.updater.sessionInProgress)
        delegate.feed = [NSString stringWithUTF8String:feedURL];
    [controller checkForUpdates:nil];
    return NULL;
}
