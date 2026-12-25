import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter, NestExpressApplication } from '@nestjs/platform-express';
import express from 'express';
import { join } from 'path';
import { AppModule } from './app.module';
import { HooksService } from './hooks/hooks.service';
import { assertRuntimeConfig, corsOrigin, trustProxy } from './security/runtime-config';

async function bootstrap() {
  assertRuntimeConfig();
  const server = express();
  server.disable('x-powered-by');
  // Only trust X-Forwarded-For when the operator says a proxy is in
  // front (TRUST_PROXY); otherwise req.ip is the socket address.
  server.set('trust proxy', trustProxy());
  server.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    // API responses are JSON, never documents: deny framing and
    // subresource loading. Routes that serve HTML (plugin apps,
    // uploads) overwrite this header with their own policy.
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    if (process.env.NODE_ENV === 'production') {
      res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    }
    const url = req.url ?? '';
    // REST discovery: point clients at the wp-json index. Prefer the
    // configured web origin; fall back to a validated Host header.
    const webOrigin = (process.env.WEB_ORIGIN ?? '').split(',')[0]?.trim();
    let discoveryOrigin = '';
    try {
      const parsed = new URL(webOrigin);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        discoveryOrigin = parsed.origin;
      }
    } catch {
      const host = req.headers.host ?? '';
      if (/^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(host)) {
        discoveryOrigin = `${req.protocol}://${host}`;
      }
    }
    if (discoveryOrigin) {
      res.setHeader('Link', `<${discoveryOrigin}/wp-json/>; rel="https://api.w.org/"`);
    }
    if (url === '/wp-json' || url === '/wp-json/') {
      req.url = '/api/wp/v2';
    } else if (url.startsWith('/wp-json/')) {
      req.url = `/api${url.slice('/wp-json'.length)}`;
    }
    next();
  });
  const app = await NestFactory.create<NestExpressApplication>(AppModule, new ExpressAdapter(server));
  app.setGlobalPrefix('api');
  app.enableCors({
    origin: corsOrigin(),
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization', 'X-OpenPress-Site', 'X-OpenPress-CSRF', 'X-OpenPress-Client', 'X-OpenPress-Unlock', 'X-OpenPress-Host'],
  });
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, transform: true }),
  );
  app.useStaticAssets(join(process.cwd(), process.env.UPLOAD_DIR ?? 'uploads'), {
    prefix: '/uploads',
    // Upload filenames are random and derivatives are content-stable, so
    // browsers/CDNs may cache them for a year (S3 objects already do).
    maxAge: '365d',
    immutable: true,
    setHeaders(res) {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    },
  });
  const port = Number(process.env.PORT ?? 4000);
  await app.listen(port);
  console.log(`OpenPress API running on http://localhost:${port}/api`);
  const hooks = app.get(HooksService);
  // Graceful shutdown: fire the shutdown action, then close the app
  // (which runs module destroy hooks). A second signal, or a handler
  // that hangs past the grace window, forces exit.
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) process.exit(1);
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down`);
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref?.();
    void (async () => {
      try {
        await hooks.doAction('shutdown', {});
      } finally {
        await app.close().catch(() => undefined);
        process.exit(0);
      }
    })();
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  // wp_loaded: Nest is up, plugins_loaded/init already fired during
  // module init, and the server is accepting requests.
  await hooks.doAction('wp_loaded', {});
}
bootstrap();
