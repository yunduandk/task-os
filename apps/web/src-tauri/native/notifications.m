#import "notifications.h"
#import <AppKit/AppKit.h>
#import <UserNotifications/UserNotifications.h>

@interface TaskOSNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@end

@implementation TaskOSNotificationDelegate

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions options))completionHandler {
    if (completionHandler) {
        if (@available(macOS 11.0, *)) {
            completionHandler(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList | UNNotificationPresentationOptionSound);
        } else {
            completionHandler(UNNotificationPresentationOptionAlert | UNNotificationPresentationOptionSound);
        }
    }
}

@end

static TaskOSNotificationDelegate *taskosDelegate = nil;

bool taskos_notifications_init(void) {
    @autoreleasepool {
        if (taskosDelegate == nil) {
            taskosDelegate = [[TaskOSNotificationDelegate alloc] init];
        }
        UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
        center.delegate = taskosDelegate;
        return true;
    }
}

bool taskos_request_notification_permission(void) {
    @autoreleasepool {
        taskos_notifications_init();

        __block BOOL granted = NO;
        dispatch_semaphore_t semaphore = dispatch_semaphore_create(0);
        UNAuthorizationOptions options = UNAuthorizationOptionBadge | UNAuthorizationOptionSound | UNAuthorizationOptionAlert;
        [[UNUserNotificationCenter currentNotificationCenter]
            requestAuthorizationWithOptions:options
                          completionHandler:^(BOOL ok, NSError * _Nullable error) {
            granted = (error == nil) && ok;
            dispatch_semaphore_signal(semaphore);
        }];
        dispatch_semaphore_wait(semaphore, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(5 * NSEC_PER_SEC)));
        return granted;
    }
}

bool taskos_send_notification(const char* identifier, const char* title, const char* body, const char* sound) {
    @autoreleasepool {
        taskos_notifications_init();

        NSString *requestId = identifier ? [NSString stringWithUTF8String:identifier] : [[NSUUID UUID] UUIDString];
        NSString *requestTitle = title ? [NSString stringWithUTF8String:title] : @"Task OS";
        NSString *requestBody = body ? [NSString stringWithUTF8String:body] : @"";

        UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
        content.title = requestTitle;
        content.body = requestBody;
        if (@available(macOS 12.0, *)) {
            content.interruptionLevel = UNNotificationInterruptionLevelActive;
            content.relevanceScore = 1.0;
        }

        if (sound && strlen(sound) > 0) {
            content.sound = [UNNotificationSound defaultSound];
        }

        UNTimeIntervalNotificationTrigger *trigger = [UNTimeIntervalNotificationTrigger triggerWithTimeInterval:0.1 repeats:NO];
        UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:requestId content:content trigger:trigger];

        dispatch_semaphore_t semaphore = dispatch_semaphore_create(0);
        __block BOOL success = YES;
        UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
        [center removePendingNotificationRequestsWithIdentifiers:@[requestId]];
        [center removeDeliveredNotificationsWithIdentifiers:@[requestId]];
        [center addNotificationRequest:request withCompletionHandler:^(NSError * _Nullable error) {
            success = (error == nil);
            dispatch_semaphore_signal(semaphore);
        }];
        dispatch_semaphore_wait(semaphore, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(5 * NSEC_PER_SEC)));

        return success;
    }
}
