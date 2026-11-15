import { Controller, Get, All, Req, Res, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request, Response } from 'express';
import { timingSafeEqual } from 'crypto';
import { createBullBoard } from '@bull-board/api';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { ExpressAdapter } from '@bull-board/express';
import { QueueService } from '../services/queue.service';
import { BullMQQueueAdapter } from '../adapters/bullmq/bullmq-queue.adapter';
import { Public } from '../../auth/decorators/public.decorator';

/**
 * Bull Board is a browser dashboard, so it cannot use the bearer token the rest
 * of the API expects: @Public() takes it out of JwtAuthGuard's hands and the
 * credential check below is the gate instead.
 *
 * That check used to run only when BULL_BOARD_EMAIL and BULL_BOARD_PASSWORD
 * were both non-empty, which meant an unset variable served the dashboard to
 * anyone who asked. The board lists job payloads, and the password-reset mail
 * job carries a usable reset token (removeOnComplete keeps the last ten), so an
 * unauthenticated read of it was enough to take over an account.
 *
 * It now refuses to serve anything until credentials are configured. Shipped
 * compose files pass no Bull Board variables, so the default is off rather than
 * open, and no deployment depends on a variable being remembered.
 */
@Public()
@Controller('queues')
export class QueueUIController {
  private readonly logger = new Logger(QueueUIController.name);
  private boardInitialized = false;
  private readonly serverAdapter: ExpressAdapter;
  private readonly bullBoardEmail: string;
  private readonly bullBoardPassword: string;
  private readonly authConfigured: boolean;

  constructor(
    private readonly queueService: QueueService,
    private readonly configService: ConfigService,
  ) {
    this.logger.log('QueueUIController instantiated');
    this.serverAdapter = new ExpressAdapter();
    this.serverAdapter.setBasePath('/api/queues');
    this.bullBoardEmail = this.configService.get<string>('BULL_BOARD_EMAIL', '') || '';
    this.bullBoardPassword = this.configService.get<string>('BULL_BOARD_PASSWORD', '') || '';
    this.authConfigured = this.bullBoardEmail !== '' && this.bullBoardPassword !== '';

    if (!this.authConfigured) {
      this.logger.warn(
        'The queue dashboard at /api/queues is disabled because BULL_BOARD_EMAIL and ' +
          'BULL_BOARD_PASSWORD are not both set. Set both to enable it; it exposes queued ' +
          'job payloads, including password-reset tokens, so it must never be left open.',
      );
    }
  }

  /**
   * Compares without leaking the answer through how long it took. Buffers of
   * different lengths make timingSafeEqual throw, so length is checked first
   * and the comparison still runs, to keep the timing of a wrong-length guess
   * indistinguishable from a wrong-value one.
   */
  private static safeEqual(supplied: string, expected: string): boolean {
    const a = Buffer.from(supplied, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) {
      timingSafeEqual(b, b);
      return false;
    }
    return timingSafeEqual(a, b);
  }

  /**
   * Returns true when the request may proceed. Otherwise it has already
   * answered and the caller must return without touching the board.
   */
  private authorize(req: Request, res: Response): boolean {
    if (!this.authConfigured) {
      // 404 rather than 503: a disabled dashboard should not advertise that it
      // exists and is one environment variable away from being reachable.
      res.status(404).send('Not found');
      return false;
    }

    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Basic ')) {
      res.setHeader('WWW-Authenticate', 'Basic realm="Bull Board"');
      res.status(401).send('Authentication required');
      return false;
    }

    const decoded = Buffer.from(authHeader.slice(6), 'base64').toString();
    const separator = decoded.indexOf(':');
    const username = separator === -1 ? decoded : decoded.slice(0, separator);
    const password = separator === -1 ? '' : decoded.slice(separator + 1);

    const userMatches = QueueUIController.safeEqual(username, this.bullBoardEmail);
    const passMatches = QueueUIController.safeEqual(password, this.bullBoardPassword);
    if (!userMatches || !passMatches) {
      res.setHeader('WWW-Authenticate', 'Basic realm="Bull Board"');
      res.status(401).send('Invalid credentials');
      return false;
    }

    return true;
  }

  @Get('test')
  test(@Req() req: Request, @Res() res: Response) {
    if (!this.authorize(req, res)) {
      return;
    }
    res.json({ status: 'ok', message: 'Queue UI Controller is reachable' });
  }

  @All(['/', '/*'])
  handle(@Req() req: Request, @Res() res: Response) {
    if (!this.authorize(req, res)) {
      return;
    }

    this.logger.debug(`QueueUI handle request: ${req.method} ${req.url}`);

    // Always check for new queues if we're on the main dashboard page
    // or if the board hasn't been initialized yet.
    if (!this.boardInitialized || req.path === '/' || req.path === '') {
      this.initializeBoard();
    }

    // Bull Board needs to see paths relative to its mount point.
    const entryPath = '/api/queues';
    if (req.url.startsWith(entryPath)) {
      req.url = req.url.substring(entryPath.length) || '/';
    }

    const router = this.serverAdapter.getRouter() as unknown as (
      req: Request,
      res: Response,
    ) => void;
    if (router) {
      router(req, res);
      return;
    }

    res.status(404).send('Queue board not initialized');
  }

  private readonly registeredQueueNames = new Set<string>();
  private readonly queueAdapters: BullMQAdapter[] = [];

  private initializeBoard() {
    try {
      const queueNames = this.queueService.getRegisteredQueues();
      let hasNewQueues = false;

      for (const name of queueNames) {
        if (!this.registeredQueueNames.has(name)) {
          try {
            const wrapper = this.queueService.getQueue(name);
            if (wrapper instanceof BullMQQueueAdapter) {
              const bullQueue = wrapper.getUnderlyingQueue();
              this.queueAdapters.push(new BullMQAdapter(bullQueue));
              this.registeredQueueNames.add(name);
              hasNewQueues = true;
              this.logger.log(`Added queue "${name}" to Bull Board`);
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.logger.error(`Failed to add queue "${name}" to Bull Board: ${message}`);
          }
        }
      }

      if (hasNewQueues || !this.boardInitialized) {
        if (this.queueAdapters.length > 0) {
          createBullBoard({
            queues: this.queueAdapters,
            serverAdapter: this.serverAdapter,
          });
          this.boardInitialized = true;
          this.logger.log(
            `Bull Board ${hasNewQueues ? 'updated' : 'initialized'} with ${this.queueAdapters.length} queues`,
          );
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Error initializing Bull Board: ${message}`);
    }
  }
}
