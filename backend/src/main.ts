import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ConfigService } from '@nestjs/config';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import * as express from 'express';
import { Logger, ValidationPipe } from '@nestjs/common';
import {
  createStaticRoutingMiddleware,
  findPublicDir,
} from './middleware/static-routing.middleware';
import { RequestContextInterceptor } from './common/request-context.interceptor';
import { assertProductionSecrets } from './common/required-secrets';
import { securityHeaders } from './common/security-headers';
import { parseTrustProxy } from './common/trust-proxy';
import * as cookieParser from 'cookie-parser';

// Suppress unhandled promise rejections from Redis connection failures
process.on('unhandledRejection', (reason: unknown) => {
  // Ignore Redis connection errors when Redis is unavailable
  if (
    reason &&
    typeof reason === 'object' &&
    (('code' in reason && reason.code === 'ECONNREFUSED') ||
      ('syscall' in reason && reason.syscall === 'connect') ||
      ('message' in reason &&
        typeof reason.message === 'string' &&
        reason.message.includes('ECONNREFUSED')))
  ) {
    return; // Silently ignore - fallback queue is being used
  }
  // Log other unhandled rejections
  console.error('Unhandled Rejection:', reason);
});

async function bootstrap() {
  // Importing AppModule has loaded .env by now. This is not ConfigModule's
  // validate option, which makes ConfigService ignore later changes to the
  // environment.
  assertProductionSecrets(process.env);

  const logger = new Logger('Bootstrap');
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const configService = app.get(ConfigService);

  const appConfig = configService.get('app');

  // Rate limits count per client address, which behind a proxy is only known
  // from X-Forwarded-For. It is believed only when the operator says how many
  // proxies to trust, since a direct client could otherwise invent its own.
  const trustProxy = parseTrustProxy(process.env.TRUST_PROXY);
  if (trustProxy !== undefined) {
    app.set('trust proxy', trustProxy);
  }

  // First, so that the statically served frontend gets them too.
  const publicDir = findPublicDir();
  app.use(securityHeaders(publicDir));

  // Increase body parser limits for AI chat and large payloads
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ limit: '10mb', extended: true }));

  // Enable cookie parsing for OIDC state management
  app.use(cookieParser());

  // Enable CORS
  app.enableCors({
    origin: process.env.CORS_ORIGINS
      ? process.env.CORS_ORIGINS.split(',')
      : [
          'http://localhost:3000',
          'http://localhost:3001',
          'http://0.0.0.0:3000',
          'http://0.0.0.0:3001',
          'http://127.0.0.1:3000',
        ],
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
    credentials: true,
  });

  // Enable ValidationPipe globally
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  // Get port and host from config
  const port = appConfig.port;
  const host = appConfig.host || '0.0.0.0';

  // Serve static files from public directory (JS, CSS, images, etc.)
  app.use(express.static(publicDir));
  app.useGlobalInterceptors(new RequestContextInterceptor());
  // Serve Next.js static HTML files and handle dynamic routing
  app.use(createStaticRoutingMiddleware(publicDir));

  // Configure Swagger documentation
  const swaggerConfig = appConfig.swagger;
  const swaggerOptions = new DocumentBuilder()
    .setTitle(swaggerConfig.title as string)
    .setDescription(swaggerConfig.description as string)
    .setVersion(swaggerConfig.version as string)
    .addBearerAuth(
      {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
        name: 'JWT',
        description: 'Enter JWT token',
        in: 'header',
      },
      'JWT-auth',
    )
    .addServer(`http://${host}:${port}`, 'Development server')
    .addServer('https://api.taskosaur.com', 'Production server')
    .build();

  const document = SwaggerModule.createDocument(app, swaggerOptions);

  // Setup Swagger UI at /api/docs
  SwaggerModule.setup('api/docs', app, document, {
    swaggerOptions: {
      persistAuthorization: true,
      tagsSorter: 'alpha',
      operationsSorter: 'alpha',
    },
  });

  await app.listen(port as string | number, host as string);
  logger.log(`Application is running on: http://${host}:${port}`);
  logger.log(
    `Swagger documentation available at: http://${host}:${port}/${swaggerConfig.path as string}`,
  );
}
bootstrap().catch((error: unknown) => {
  // Left to the unhandledRejection handler above, a failed start would exit 0.
  console.error(error);
  process.exit(1);
});
