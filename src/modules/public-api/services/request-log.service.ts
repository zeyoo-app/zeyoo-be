import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '@platform/database/prisma.service';

/** How long Open API calls are kept in the request log. */
export const REQUEST_LOG_RETENTION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface RequestLogEntry {
  apiKeyId: string;
  organizationId: string;
  method: string;
  route: string;
  status: number;
  durationMs: number;
}

@Injectable()
export class RequestLogService {
  private readonly logger = new Logger(RequestLogService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Never fails the request it describes: a lost log line is only logged. */
  async record(entry: RequestLogEntry): Promise<void> {
    try {
      await this.prisma.apiRequestLog.create({ data: entry });
    } catch (error) {
      this.logger.warn(`Could not log ${entry.method} ${entry.route}: ${String(error)}`);
    }
  }

  async purge(now = new Date()): Promise<number> {
    const { count } = await this.prisma.apiRequestLog.deleteMany({
      where: { createdAt: { lt: new Date(now.getTime() - REQUEST_LOG_RETENTION_DAYS * DAY_MS) } },
    });
    return count;
  }
}
