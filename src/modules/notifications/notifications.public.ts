// Public surface of the notifications module. Other modules import ONLY from here.
export { NotificationsModule } from './notifications.module';
export { NotificationService } from './services/notification.service';
export type { NewNotification, NotifyOptions } from './services/notification.service';
