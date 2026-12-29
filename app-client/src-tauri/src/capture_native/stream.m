#import <Accelerate/Accelerate.h>
#import <AppKit/AppKit.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>

// The capture window is also reused for pins. Keep ordinary pins below
// system UI, and never change the application's global presentation mode.
void STSetCaptureWindow(void *handle, int capturing) {
    NSWindow *window = (__bridge NSWindow *)handle;
    window.level = capturing ? NSPopUpMenuWindowLevel + 1 : NSFloatingWindowLevel;
    window.alphaValue = capturing ? 0.999 : 1.0;
}

// A hidden menu bar or a display without one has no matching on-screen
// window. Use its actual bounds, including on screens with a camera housing.
double STMenuBarHeight(int x, int y, double width) {
    @autoreleasepool {
        NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
            kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
        for (NSDictionary *info in windows) {
            if ([info[(__bridge NSString *)kCGWindowLayer] integerValue] != NSMainMenuWindowLevel) continue;
            CGRect frame;
            if (!CGRectMakeWithDictionaryRepresentation(
                (__bridge CFDictionaryRef)info[(__bridge NSString *)kCGWindowBounds], &frame)) continue;
            if (CGRectGetMinX(frame) == x && CGRectGetMinY(frame) == y &&
                fabs(CGRectGetWidth(frame) - width) < 1) return CGRectGetHeight(frame);
        }
        return 0;
    }
}

// Core Graphics also lists click-through surfaces (e.g. a chat watermark).
// Ask AppKit which window actually receives the point below our overlay.
int STWheelWindow(unsigned int overlay, int x, int y) {
    double height = CGDisplayBounds(CGMainDisplayID()).size.height;
    NSInteger number = [NSWindow windowNumberAtPoint:NSMakePoint(x, height - y)
                      belowWindowWithWindowNumber:overlay];
    return number > 0 && number <= INT_MAX ? (int)number : 0;
}

// Build only the window address with AppKit. No mouse movement is posted.
// For a foreign window there is no NSWindow in this process, so AppKit
// converts the local point using the main display's flipped coordinate base.
int STPostWheel(pid_t pid, int number, double x, double y, double height, int pixels) {
    @autoreleasepool {
        double base = pid == getpid() ? height : CGDisplayBounds(CGMainDisplayID()).size.height;
        NSEvent *address = [NSEvent mouseEventWithType:NSEventTypeMouseMoved
            location:NSMakePoint(x, base-y) modifierFlags:0
            timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:number
            context:nil eventNumber:0 clickCount:0 pressure:0];
        CGEventRef raw = address.CGEvent;
        if (!raw) return 0;
        CGEventRef wheel = CGEventCreateCopy(raw);
        if (!wheel) return 0;
        CGEventSetType(wheel, kCGEventScrollWheel);
        CGEventSetFlags(wheel, 0);
        CGEventSetIntegerValueField(wheel, kCGScrollWheelEventIsContinuous, 1);
        CGEventSetIntegerValueField(wheel, kCGScrollWheelEventDeltaAxis1, pixels > 0 ? -1 : 1);
        CGEventSetIntegerValueField(wheel, kCGScrollWheelEventPointDeltaAxis1, -pixels);
        CGEventSetDoubleValueField(wheel, kCGScrollWheelEventFixedPtDeltaAxis1, -pixels / 10.0);
        CGEventPostToPid(pid, wheel);
        CFRelease(wheel);
        return 1;
    }
}

// Hold a few complete samples for short bursts. Leave spare IOSurfaces in
// ScreenCaptureKit's pool for the sample being read and for the producer.
enum { PendingFrames = 3 };

API_AVAILABLE(macos(14.0))
@interface STScrollOutput : NSObject <SCStreamOutput, SCStreamDelegate> {
    NSCondition *_ready;
    NSMutableArray *_samples;
    BOOL _failed;
    id _background;
}
@property(nonatomic) CGRect region;
- (int)readRGBA:(uint8_t *)rgba length:(size_t)length;
- (int)background:(uint8_t *)rgba width:(size_t)w height:(size_t)h;
@end

@implementation STScrollOutput
- (instancetype)init {
    if ((self = [super init])) {
        _ready = [NSCondition new];
        _samples = [NSMutableArray new];
    }
    return self;
}

- (void)fail {
    [_ready lock];
    _failed = YES;
    [_ready broadcast];
    [_ready unlock];
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    [self fail];
}

- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sample
        ofType:(SCStreamOutputType)type {
    if (type != SCStreamOutputTypeScreen || !CMSampleBufferIsValid(sample)) return;
    NSArray *attachments = (__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(sample, false);
    NSNumber *status = [attachments.firstObject objectForKey:SCStreamFrameInfoStatus];
    if (!status || status.integerValue == SCFrameStatusIdle) return;
    if (status.integerValue != SCFrameStatusComplete && status.integerValue != SCFrameStatusStarted) {
        [self fail];
        return;
    }
    if (!CMSampleBufferGetImageBuffer(sample)) return;
    [_ready lock];
    if (_samples.count == PendingFrames) [_samples removeObjectAtIndex:0];
    [_samples addObject:(__bridge id)sample];
    [_ready signal];
    [_ready unlock];
}

- (int)readRGBA:(uint8_t *)rgba length:(size_t)length {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:0.075];
    [_ready lock];
    while (!_failed && !_samples.count && [_ready waitUntilDate:deadline]) {}
    BOOL failed = _failed;
    // The IOSurface may be recycled as soon as the sample is released.
    __attribute__((objc_precise_lifetime)) id sample = _samples.firstObject;
    if (sample) {
        [_samples removeObjectAtIndex:0];
        _background = sample;
    }
    [_ready unlock];
    if (failed) return -1;
    if (!sample) return 0;

    CVPixelBufferRef pixels = CMSampleBufferGetImageBuffer((__bridge CMSampleBufferRef)sample);
    const size_t x=_region.origin.x, y=_region.origin.y, w=_region.size.width, h=_region.size.height;
    if (x+w>CVPixelBufferGetWidth(pixels) || y+h>CVPixelBufferGetHeight(pixels)) return -1;
    int result = -1;
    if (CVPixelBufferGetPixelFormatType(pixels) == kCVPixelFormatType_32BGRA &&
        h && w == length / 4 / h && w * h * 4 == length &&
        CVPixelBufferLockBaseAddress(pixels, kCVPixelBufferLock_ReadOnly) == kCVReturnSuccess) {
        vImage_Buffer src = {CVPixelBufferGetBaseAddress(pixels), h, w, CVPixelBufferGetBytesPerRow(pixels)};
        if (src.data) src.data = (uint8_t *)src.data + y*src.rowBytes + x*4;
        vImage_Buffer dst = {rgba, h, w, w * 4};
        const uint8_t channels[] = {2, 1, 0, 3};
        if (src.data && vImagePermuteChannels_ARGB8888(&src, &dst, channels, kvImageNoFlags) == kvImageNoError) {
            result = 1;
        }
        CVPixelBufferUnlockBaseAddress(pixels, kCVPixelBufferLock_ReadOnly);
    }
    return result;
}

// Use the same native pixels for the desktop and selection. Consume each
// sample at most once without starting a second capture stream.
- (int)background:(uint8_t *)rgba width:(size_t)w height:(size_t)h {
    [_ready lock];
    __attribute__((objc_precise_lifetime)) id sample=_background;
    _background=nil;
    [_ready unlock];
    if (!sample) return 0;
    CVPixelBufferRef p=CMSampleBufferGetImageBuffer((__bridge CMSampleBufferRef)sample);
    if (!w || !h || w!=CVPixelBufferGetWidth(p) || h!=CVPixelBufferGetHeight(p) ||
        CVPixelBufferGetPixelFormatType(p)!=kCVPixelFormatType_32BGRA ||
        CVPixelBufferLockBaseAddress(p,kCVPixelBufferLock_ReadOnly)!=kCVReturnSuccess) return -1;
    vImage_Buffer src={CVPixelBufferGetBaseAddress(p),CVPixelBufferGetHeight(p),CVPixelBufferGetWidth(p),CVPixelBufferGetBytesPerRow(p)};
    vImage_Buffer dst={rgba,h,w,w*4};
    const uint8_t channels[]={2,1,0,3};
    int ok=src.data && vImagePermuteChannels_ARGB8888(&src,&dst,channels,kvImageNoFlags)==kvImageNoError;
    CVPixelBufferUnlockBaseAddress(p,kCVPixelBufferLock_ReadOnly);
    return ok ? 1 : -1;
}
@end

// Keep ownership separate from the delegate to avoid a stream/output cycle.
API_AVAILABLE(macos(14.0))
@interface STScrollSession : NSObject
@property(nonatomic, strong) SCStream *stream;
@property(nonatomic, strong) STScrollOutput *output;
@end

@implementation STScrollSession
- (void)dealloc {
    SCStream *stream = _stream;
    STScrollOutput *output = _output;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
        [stream stopCaptureWithCompletionHandler:^(NSError *error) {
            [stream removeStreamOutput:output type:SCStreamOutputTypeScreen error:NULL];
        }];
    });
}
@end

API_AVAILABLE(macos(14.0))
void *STStreamOpen(CGDirectDisplayID displayID, CGWindowID overlayID, double scale, const uint32_t *region) {
    @autoreleasepool {
        dispatch_time_t deadline = dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC);
        __block SCShareableContent *content = nil;
        dispatch_semaphore_t listed = dispatch_semaphore_create(0);
        [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES
            completionHandler:^(SCShareableContent *result, NSError *error) {
                content = result;
                dispatch_semaphore_signal(listed);
            }];
        if (dispatch_semaphore_wait(listed, deadline)) return NULL;
        SCDisplay *display = nil;
        SCWindow *overlay = nil;
        for (SCDisplay *item in content.displays) if (item.displayID == displayID) display = item;
        for (SCWindow *item in content.windows) if (item.windowID == overlayID) overlay = item;
        if (!display || !overlay) return NULL;
        SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:display excludingWindows:@[overlay]];
        if (fabs(filter.pointPixelScale - scale) > 0.001) return NULL;

        SCStreamConfiguration *config = [SCStreamConfiguration new];
        config.width = (size_t)llround(display.frame.size.width * scale);
        config.height = (size_t)llround(display.frame.size.height * scale);
        config.showsCursor = NO;
        config.pixelFormat = kCVPixelFormatType_32BGRA;
        config.minimumFrameInterval = kCMTimeZero;
        config.queueDepth = PendingFrames + 3;

        STScrollOutput *output = [STScrollOutput new];
        output.region = CGRectMake(region[0],region[1],region[2],region[3]);
        SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:output];
        dispatch_queue_t queue = dispatch_queue_create("local.supertoolbox.capture", DISPATCH_QUEUE_SERIAL);
        if (![stream addStreamOutput:output type:SCStreamOutputTypeScreen
                 sampleHandlerQueue:queue error:NULL]) return NULL;
        // A late success after timeout releases its session in the completion
        // block, so stopCapture never races an unfinished startCapture.
        dispatch_semaphore_t started = dispatch_semaphore_create(0);
        __block STScrollSession *session = nil;
        [stream startCaptureWithCompletionHandler:^(NSError *error) {
            if (!error) {
                session = [STScrollSession new];
                session.output = output;
                session.stream = stream;
            }
            dispatch_semaphore_signal(started);
        }];
        if (dispatch_semaphore_wait(started, deadline)) return NULL;
        return (__bridge_retained void *)session;
    }
}

API_AVAILABLE(macos(14.0))
int STStreamRead(void *handle, uint8_t *rgba, size_t length) {
    @autoreleasepool {
        STScrollSession *session = (__bridge STScrollSession *)handle;
        return [session.output readRGBA:rgba length:length];
    }
}

API_AVAILABLE(macos(14.0))
void STStreamClose(void *handle) {
    @autoreleasepool {
        (void)CFBridgingRelease(handle);
    }
}

API_AVAILABLE(macos(14.0))
int STStreamBackground(void *handle,uint8_t *rgba,size_t width,size_t height) {
    @autoreleasepool {
        STScrollSession *session = (__bridge STScrollSession *)handle;
        return [session.output background:rgba width:width height:height];
    }
}
