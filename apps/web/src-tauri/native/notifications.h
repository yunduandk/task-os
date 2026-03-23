#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>

bool taskos_notifications_init(void);
bool taskos_request_notification_permission(void);
bool taskos_send_notification(const char* identifier, const char* title, const char* body, const char* sound);
