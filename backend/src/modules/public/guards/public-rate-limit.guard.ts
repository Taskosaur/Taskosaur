import { Injectable, CanActivate, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request, Response } from 'express';
import { RateLimitStore, tooManyRequests } from 'src/common/rate-limit.store';

const store = new RateLimitStore();

interface RateLimitConfig {
  limit: number;
  windowMs: number;
}

export const RATE_LIMIT_KEY = 'rate_limit';
export const RateLimit = (limit: number, windowMs: number = 60000) => {
  return (target: object, propertyKey?: string, descriptor?: PropertyDescriptor) => {
    if (descriptor) {
      Reflect.defineMetadata(
        RATE_LIMIT_KEY,
        { limit, windowMs },
        descriptor.value as object,
      );
    } else {
      Reflect.defineMetadata(RATE_LIMIT_KEY, { limit, windowMs }, target);
    }
  };
};

@Injectable()
export class PublicRateLimitGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request & { user?: { id?: string } }>();
    // The path only. A query string is the caller's to write, and would let a
    // request choose which bucket it is counted in.
    const endpoint = this.getEndpointType(request.originalUrl.split('?')[0]);
    const handler = context.getHandler();
    const controller = context.getClass();

    const onHandler = this.reflector.get<RateLimitConfig | undefined>(RATE_LIMIT_KEY, handler);
    const onClass = this.reflector.get<RateLimitConfig | undefined>(RATE_LIMIT_KEY, controller);
    const { limit, windowMs } = onHandler ?? onClass ?? this.getDefaultLimit(endpoint);

    // A declared limit counts exactly the routes it is written on.
    const bucket = onHandler
      ? `${controller.name}.${handler.name}`
      : onClass
        ? controller.name
        : endpoint;
    // A signed-in caller is counted as themselves, so colleagues behind one
    // address do not use up each other's allowance.
    const caller = request.user?.id ? `user:${request.user.id}` : `ip:${request.ip ?? 'unknown'}`;

    const window = store.hit(`${caller}|${bucket}`, windowMs);
    if (window.count > limit) throw tooManyRequests(window.resetTime);

    const response = context.switchToHttp().getResponse<Response>();
    response.setHeader('X-RateLimit-Limit', limit);
    response.setHeader('X-RateLimit-Remaining', Math.max(0, limit - window.count));
    response.setHeader('X-RateLimit-Reset', Math.ceil(window.resetTime / 1000));
    return true;
  }

  private getEndpointType(url: string): string {
    if (url.includes('/search')) return 'search';
    if (url.includes('/projects') && !url.includes('/projects/'))
      return 'projects';
    if (url.includes('/tasks')) return 'tasks';
    if (url.includes('/sprints')) return 'sprints';
    if (url.includes('/calendar')) return 'calendar';
    return 'default';
  }

  private getDefaultLimit(endpoint: string): {
    limit: number;
    windowMs: number;
  } {
    const limits: Record<string, { limit: number; windowMs: number }> = {
      search: { limit: 10, windowMs: 60000 }, // 10 per minute for search
      projects: { limit: 50, windowMs: 60000 }, // 50 per minute for project lists
      tasks: { limit: 30, windowMs: 60000 }, // 30 per minute for tasks
      sprints: { limit: 30, windowMs: 60000 }, // 30 per minute for sprints
      calendar: { limit: 20, windowMs: 60000 }, // 20 per minute for calendar
      default: { limit: 100, windowMs: 60000 }, // 100 per minute for other endpoints
    };

    return limits[endpoint] || limits.default;
  }
}

// Export rate limit decorators for easy use
export const SearchRateLimit = () => RateLimit(10, 60000); // 10 per minute
export const ProjectRateLimit = () => RateLimit(50, 60000); // 50 per minute
export const TaskRateLimit = () => RateLimit(30, 60000); // 30 per minute
export const DefaultRateLimit = () => RateLimit(100, 60000); // 100 per minute
