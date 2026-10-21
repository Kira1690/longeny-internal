import type { GdprSubject } from '@longeny/types';
import type { GdprService } from '../gdpr/gdpr.service.js';
import type { BookingService } from '../services/booking.service.js';
import type { NotificationService } from '../services/notification.service.js';

const emptySubject = (userId: string): GdprSubject => ({
  profileIds: [],
  accountIds: [userId],
  providerIds: [],
  emails: [],
});

export class InternalController {
  constructor(
    private bookingService: BookingService,
    private notificationService: NotificationService,
    private gdpr: GdprService,
  ) {}

  // POST /internal/gdpr/export (V-W14-1): the orchestrator names the subject in full.
  exportSubject = async ({ body }: { body: { subject: GdprSubject } }) => ({
    success: true,
    data: await this.gdpr.export(body.subject),
    meta: { timestamp: new Date().toISOString() },
  });

  // POST /internal/gdpr/erase (V-W14-1). Idempotent.
  eraseSubject = async ({ body }: { body: { subject: GdprSubject } }) => ({
    success: true,
    data: await this.gdpr.erase(body.subject),
    meta: { timestamp: new Date().toISOString() },
  });

  // GET /internal/gdpr/user-data/:userId
  getUserData = async ({ params }: any) => {
    const [bookings, notifications] = await Promise.all([
      this.bookingService.getUserBookingsForExport(params.userId),
      this.notificationService.getUserNotificationsForExport(params.userId),
    ]);
    const subject = (await this.gdpr.resolveSubject(params.userId)) ?? emptySubject(params.userId);

    return {
      success: true,
      data: {
        bookings,
        notifications,
        // V-W14-1: every table of the registry, keyed by the account's profiles and ids.
        registry: await this.gdpr.export(subject),
        exportedAt: new Date().toISOString(),
      },
      meta: { timestamp: new Date().toISOString() },
    };
  };

  // DELETE /internal/gdpr/user-data/:userId
  deleteUserData = async ({ params }: any) => {
    // The registry covers every table, including the bookings' profile link and the provider
    // notes, which the earlier two-call version left behind.
    const subject = (await this.gdpr.resolveSubject(params.userId)) ?? emptySubject(params.userId);
    const report = await this.gdpr.erase(subject);

    return {
      success: true,
      data: {
        anonymized: true,
        userId: params.userId,
        processedAt: new Date().toISOString(),
        tables: report.tables,
      },
      message: 'User data anonymized/deleted from booking service',
      meta: { timestamp: new Date().toISOString() },
    };
  };
}
