import path from 'node:path';
import { createServer, type Server } from 'node:http';
import { timingSafeEqual } from 'node:crypto';

import compression from 'compression';
import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';

import { getConfig } from '@/config';
import { CostAnalyzerService } from '@/services/cost-analyzer';
import { OptimizerService } from '@/services/optimizer';
import { ResourceDetectorService } from '@/services/resource-detector';
import { createDashboardRouter } from '@/dashboard/routes';
import { createLogger } from '@/utils/logger';

export type DashboardServerOptions = {
  port?: number;
  host?: string;
  allowedHosts?: string[];
  authUsername?: string;
  authPassword?: string;
  subscriptionId?: string;
  costAnalyzer?: CostAnalyzerService;
  resourceDetector?: ResourceDetectorService;
  optimizer?: OptimizerService;
  publicDir?: string;
};

const logger = createLogger({ service: 'dashboard-server' });
const apiRateLimit = rateLimit({
  windowMs: 60_000,
  limit: 300,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many requests' },
});

export const errorToMessage = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (typeof error === 'object' && error !== null) {
    return JSON.stringify(error);
  }
  return 'Unknown error';
};

/**
 * Builds the Express application for the dashboard.
 */
export const createDashboardApp = (options: DashboardServerOptions = {}): Express => {
  const app = express();
  const publicDir = options.publicDir ?? path.join(__dirname, 'public');
  const config = options.subscriptionId ? null : getConfig();
  const runtimeConfig = getConfig();
  const subscriptionId = options.subscriptionId ?? config?.AZURE_SUBSCRIPTION_ID ?? 'unknown-subscription';
  const allowedHosts = new Set(
    (options.allowedHosts ?? runtimeConfig.DASHBOARD_ALLOWED_HOSTS.split(',').map((host) => host.trim()))
      .map((host) => host.toLowerCase()),
  );
  const authUsername = options.authUsername ?? runtimeConfig.DASHBOARD_USERNAME;
  const authPassword = options.authPassword ?? runtimeConfig.DASHBOARD_PASSWORD;
  const authConfigured = authUsername !== undefined && authPassword !== undefined;
  const costAnalyzer = options.costAnalyzer ?? new CostAnalyzerService();
  const resourceDetector =
    options.resourceDetector ?? new ResourceDetectorService(undefined, subscriptionId);
  const optimizer = options.optimizer ?? new OptimizerService();

  app.use(helmet());
  app.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    next();
  });
  app.use((request, response, next) => {
    const hostHeader = request.get('host');
    const origin = request.get('origin');
    if (!hostHeader) {
      response.status(403).json({ error: 'Missing Host header' });
      return;
    }
    const host = hostHeader.replace(/^\[/, '').replace(/\](?=:)/, '').replace(/:\d+$/, '').toLowerCase();
    if (!allowedHosts.has(host)) {
      response.status(403).json({ error: 'Host is not allowed' });
      return;
    }
    if (authConfigured) {
      const authorization = request.get('authorization');
      const [scheme, encoded] = authorization?.split(/\s+/) ?? [];
      if (scheme?.toLowerCase() !== 'basic' || !encoded) {
        response.set('WWW-Authenticate', 'Basic realm="Azure Cost Analyzer", charset="UTF-8"');
        response.status(401).json({ error: 'Authentication required' });
        return;
      }
      const decoded = Buffer.from(encoded, 'base64').toString('utf8');
      const separator = decoded.indexOf(':');
      const username = separator >= 0 ? decoded.slice(0, separator) : '';
      const password = separator >= 0 ? decoded.slice(separator + 1) : '';
      const usernameBytes = Buffer.from(username);
      const passwordBytes = Buffer.from(password);
      const expectedUsername = Buffer.from(authUsername ?? '');
      const expectedPassword = Buffer.from(authPassword ?? '');
      const usernameMatches = usernameBytes.length === expectedUsername.length &&
        timingSafeEqual(usernameBytes, expectedUsername);
      const passwordMatches = passwordBytes.length === expectedPassword.length &&
        timingSafeEqual(passwordBytes, expectedPassword);
      if (!usernameMatches || !passwordMatches) {
        response.set('WWW-Authenticate', 'Basic realm="Azure Cost Analyzer", charset="UTF-8"');
        response.status(401).json({ error: 'Invalid credentials' });
        return;
      }
    }
    if (origin) {
      try {
        const parsed = new URL(origin);
        if (parsed.protocol !== 'http:' || parsed.host.toLowerCase() !== hostHeader.toLowerCase()) {
          response.status(403).json({ error: 'Cross-origin access is not allowed' });
          return;
        }
      } catch {
        response.status(403).json({ error: 'Invalid origin' });
        return;
      }
    }
    next();
  });
  app.use(compression());
  app.use(express.json());
  app.use(apiRateLimit);
  app.get('/health', (_request, response) => {
    response.json({ status: 'ok', timestamp: new Date().toISOString() });
  });
  app.use(express.static(publicDir));
  app.use(
    createDashboardRouter({
      costAnalyzer,
      resourceDetector,
      optimizer,
      subscriptionId,
      publicDir,
      cacheTtlMinutes: runtimeConfig.CACHE_TTL_MINUTES,
    }),
  );
  app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    const message = errorToMessage(error);
    logger.error('Dashboard request failed', { error: message });
    response.status(500).json({ error: message });
  });

  return app;
};

/**
 * Starts the dashboard HTTP server with graceful shutdown hooks.
 */
export const startDashboardServer = async (options: DashboardServerOptions = {}): Promise<Server> => {
  const config = getConfig();
  const port = options.port ?? config.DASHBOARD_PORT;
  const host = options.host ?? config.DASHBOARD_HOST;
  const authUsername = options.authUsername ?? config.DASHBOARD_USERNAME;
  const authPassword = options.authPassword ?? config.DASHBOARD_PASSWORD;
  const remoteHost = !['127.0.0.1', 'localhost', '::1'].includes(host.toLowerCase());
  if (remoteHost && (!authUsername || !authPassword)) {
    throw new Error('Remote dashboard binding requires DASHBOARD_USERNAME and DASHBOARD_PASSWORD');
  }
  const app = createDashboardApp(options);
  const server = createServer(app);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const shutdown = (signal: string): void => {
    logger.info('Shutting down dashboard server', { signal });
    server.close();
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  logger.info('Dashboard server started on loopback');
  return server;
};
