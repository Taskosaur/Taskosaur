import { HttpException, HttpStatus } from '@nestjs/common';

interface Window {
  count: number;
  resetTime: number;
}

/** Past this many keys, expired windows are swept before another is added. */
const SWEEP_THRESHOLD = 10_000;

/**
 * Fixed-window counters held in this process. With several instances behind a
 * load balancer each one counts for itself, so the effective limit is multiplied
 * by the number of instances.
 */
export class RateLimitStore {
  private readonly windows = new Map<string, Window>();

  hit(key: string, windowMs: number, now = Date.now()): Window {
    const existing = this.windows.get(key);
    if (existing && now <= existing.resetTime) {
      existing.count++;
      return existing;
    }
    if (this.windows.size >= SWEEP_THRESHOLD) this.sweep(now);
    const fresh = { count: 1, resetTime: now + windowMs };
    this.windows.set(key, fresh);
    return fresh;
  }

  sweep(now = Date.now()): void {
    for (const [key, window] of this.windows) {
      if (now > window.resetTime) this.windows.delete(key);
    }
  }
}

export function tooManyRequests(resetTime: number, now = Date.now()): HttpException {
  return new HttpException(
    {
      message: 'Too many requests. Please try again later.',
      error: 'Too Many Requests',
      statusCode: HttpStatus.TOO_MANY_REQUESTS,
      retryAfter: Math.max(1, Math.ceil((resetTime - now) / 1000)),
    },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}
