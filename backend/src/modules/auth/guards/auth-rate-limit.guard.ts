import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request, Response } from 'express';
import { RateLimitStore, tooManyRequests } from 'src/common/rate-limit.store';

const AUTH_RATE_LIMIT_KEY = 'auth_rate_limit';
const MINUTE = 60_000;

interface AuthRateLimitOptions {
  windowMinutes: number;
  /** Attempts from one address, whichever account they name. */
  perIp: number;
  /** Attempts naming one account from one address. */
  perIpAndEmail?: number;
  /** Attempts naming one account from anywhere. Only for actions that cannot lock its owner out. */
  perEmail?: number;
}

export const AuthRateLimit = (options: AuthRateLimitOptions) =>
  SetMetadata(AUTH_RATE_LIMIT_KEY, options);

/**
 * Limits for the routes that need no session. The address comes from Express,
 * which only believes X-Forwarded-For when TRUST_PROXY says to. An instance
 * behind an undeclared proxy sees every visitor as one address, so perIp is
 * generous and perIpAndEmail does the work against password guessing.
 */
@Injectable()
export class AuthRateLimitGuard implements CanActivate {
  private readonly store = new RateLimitStore();

  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const options = this.reflector.get<AuthRateLimitOptions | undefined>(
      AUTH_RATE_LIMIT_KEY,
      context.getHandler(),
    );
    if (!options) return true;

    const request = context.switchToHttp().getRequest<Request>();
    const route = context.getHandler().name;
    const ip = request.ip ?? 'unknown';
    const rawEmail: unknown = (request.body as { email?: unknown } | undefined)?.email;
    const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase().slice(0, 320) : '';

    const checks: [string, number | undefined][] = [
      [`${route}|ip|${ip}`, options.perIp],
      [`${route}|ip+email|${ip}|${email}`, email ? options.perIpAndEmail : undefined],
      [`${route}|email|${email}`, email ? options.perEmail : undefined],
    ];

    for (const [key, limit] of checks) {
      if (limit === undefined) continue;
      const window = this.store.hit(key, options.windowMinutes * MINUTE);
      if (window.count > limit) {
        const error = tooManyRequests(window.resetTime);
        const { retryAfter } = error.getResponse() as { retryAfter: number };
        context.switchToHttp().getResponse<Response>().setHeader('Retry-After', retryAfter);
        throw error;
      }
    }
    return true;
  }
}
