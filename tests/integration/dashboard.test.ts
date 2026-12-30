import path from 'node:path';
import { createServer } from 'node:http';

import request from 'supertest';

import { createDashboardApp, errorToMessage, startDashboardServer } from '@/dashboard/server';
import { resetConfig } from '@/config';
import {
  mockCostSummary,
  mockIdleResources,
  mockRecommendations,
  validEnv,
} from '../fixtures/mock-data';

import type { Express } from 'express';

const makeApp = (): Express =>
  createDashboardApp({
    publicDir: path.resolve(__dirname, '../../src/dashboard/public'),
    subscriptionId: 'sub-id',
    costAnalyzer: {
      queryCosts: vi.fn(async () => mockCostSummary),
    } as never,
    resourceDetector: {
      detectAll: vi.fn(async () => mockIdleResources),
    } as never,
    optimizer: {
      generateRecommendations: vi.fn(async () => mockRecommendations),
    } as never,
  });

describe('dashboard routes', () => {
  const app = makeApp();

  it('returns health status', async () => {
    const response = await request(app).get('/health');
    expect(response.status).toBe(200);
    expect(response.body.status).toBe('ok');
  });

  it('returns health response with ISO timestamp', async () => {
    const before = Date.now();
    const response = await request(app).get('/health');
    const after = Date.now();
    expect(response.status).toBe(200);
    expect(response.body.timestamp).toBeDefined();
    const ts = new Date(response.body.timestamp as string).getTime();
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(after);
  });

  it('returns cost summary', async () => {
    const response = await request(app).get('/api/costs?period=3&groupBy=service');
    expect(response.status).toBe(200);
    expect(response.body.totalAmount).toBe(1105);
  });

  it('returns idle resources', async () => {
    const response = await request(app).get('/api/resources/idle');
    expect(response.status).toBe(200);
    expect(response.body).toHaveLength(2);
  });

  it('returns recommendations', async () => {
    const response = await request(app).get('/api/recommendations');
    expect(response.status).toBe(200);
    expect(response.body[0].id).toBe('rec-1');
  });

  it('returns summary statistics', async () => {
    const response = await request(app).get('/api/summary');
    expect(response.status).toBe(200);
    expect(response.body.idleResourceCount).toBe(2);
    expect(response.body.cashCapture.items[0].status).toBe('unquantified');
    expect(response.body.cashCapture.conditionalEstimateByCurrency).toEqual({});
  });

  it('exposes partial detector coverage without changing existing list response shapes', async () => {
    const partialApp = createDashboardApp({
      subscriptionId: 'sub',
      costAnalyzer: { queryCosts: vi.fn(async () => mockCostSummary) } as never,
      resourceDetector: {
        detectAll: vi.fn(async () => mockIdleResources),
        getDetectionWarnings: () => ['Detector "Storage" indisponível: cobertura parcial.'],
      } as never,
      optimizer: { generateRecommendations: vi.fn(async () => mockRecommendations) } as never,
    });
    const summary = await request(partialApp).get('/api/summary');
    expect(summary.body.warnings).toEqual([expect.stringContaining('Storage')]);
    for (const endpoint of ['/api/resources/idle', '/api/recommendations']) {
      const response = await request(partialApp).get(endpoint);
      expect(response.status).toBe(200);
      expect(Array.isArray(response.body)).toBe(true);
      expect(response.headers['x-analysis-partial']).toBe('true');
    }
  });

  it('serves the dashboard frontend', async () => {
    const response = await request(app).get('/');
    expect(response.status).toBe(200);
    expect(response.text).toContain('Azure Cost Analyzer Dashboard');
    expect(response.text).toContain('<script src="/dashboard.js" defer></script>');
    expect(response.text).not.toMatch(/\son(?:click|input|change)=/);
    expect(response.headers['content-security-policy']).toContain("script-src 'self'");
    const script = await request(app).get('/dashboard.js');
    expect(script.status).toBe(200);
    expect(script.text).toContain("addEventListener('click', loadAll)");
  });

  it('builds one consistent dashboard snapshot with both billing dimensions', async () => {
    const detectAll = vi.fn(async () => mockIdleResources);
    const queryCosts = vi.fn(async (_subscription: string, _start: string, _end: string, group: string) => ({
      ...mockCostSummary,
      currency: 'BRL',
      byLocation: group === 'location' ? { brazilsouth: 1105 } : {},
    }));
    const snapshotApp = createDashboardApp({
      subscriptionId: 'sub',
      costAnalyzer: { queryCosts } as never,
      resourceDetector: { detectAll } as never,
      optimizer: { generateRecommendations: vi.fn(async () => mockRecommendations) } as never,
    });
    const response = await request(snapshotApp).get('/api/dashboard');
    expect(response.status).toBe(200);
    expect(response.body.costs.currency).toBe('BRL');
    expect(response.body.estimateCurrency).toBe('USD');
    expect(response.body.byLocation).toEqual({ brazilsouth: 1105 });
    expect(detectAll).toHaveBeenCalledTimes(1);
    expect(queryCosts.mock.calls.map((call) => call[3]).sort()).toEqual(['location', 'service']);
  });

  it('validates invalid costs query parameters', async () => {
    const response = await request(app).get('/api/costs?period=99');
    expect(response.status).toBe(500);
    expect(response.body.error).toContain('"period"');
  });

  it('normalizes non-Error values with errorToMessage', () => {
    const nonErrorValue = [{ code: 'invalid_period', path: ['period'] }];
    expect(errorToMessage(nonErrorValue)).toBe(JSON.stringify(nonErrorValue));
    expect(errorToMessage('plain error')).toBe('plain error');
    expect(errorToMessage(null)).toBe('Unknown error');
  });

  it('returns JSON error body from the error handler', async () => {
    const response = await request(app).get('/api/costs?period=99');
    expect(response.status).toBe(500);
    expect(response.headers['content-type']).toMatch(/json/);
    expect(response.body).toHaveProperty('error');
  });

  it.each(['/dashboard', '/reports'])('falls back to index html for %s', async (route) => {
    const response = await request(app).get(route);
    expect(response.status).toBe(200);
    expect(response.text).toContain('Azure Cost Analyzer Dashboard');
  });

  it('does not expose dashboard data to cross-origin browser scripts', async () => {
    const response = await request(app)
      .get('/api/summary')
      .set('Origin', 'http://localhost:3001');
    expect(response.status).toBe(403);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('rejects non-local Host headers to prevent DNS rebinding', async () => {
    const response = await request(app).get('/api/summary').set('Host', 'example.invalid');
    expect(response.status).toBe(403);
  });

  it('requires basic auth when dashboard credentials are configured', async () => {
    const protectedApp = createDashboardApp({
      subscriptionId: 'sub',
      authUsername: 'finops',
      authPassword: 'a-secure-dashboard-password',
      publicDir: path.resolve(__dirname, '../../src/dashboard/public'),
      costAnalyzer: { queryCosts: vi.fn(async () => mockCostSummary) } as never,
      resourceDetector: { detectAll: vi.fn(async () => mockIdleResources) } as never,
      optimizer: { generateRecommendations: vi.fn(async () => mockRecommendations) } as never,
    });
    const unauthorized = await request(protectedApp).get('/api/summary');
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers['www-authenticate']).toContain('Basic');
    const authorized = await request(protectedApp)
      .get('/api/summary')
      .auth('finops', 'a-secure-dashboard-password');
    expect(authorized.status).toBe(200);
  });

  it('rejects invalid basic auth credentials', async () => {
    const protectedApp = createDashboardApp({
      subscriptionId: 'sub',
      authUsername: 'finops',
      authPassword: 'a-secure-dashboard-password',
      costAnalyzer: { queryCosts: vi.fn(async () => mockCostSummary) } as never,
      resourceDetector: { detectAll: vi.fn(async () => mockIdleResources) } as never,
      optimizer: { generateRecommendations: vi.fn(async () => mockRecommendations) } as never,
    });
    const response = await request(protectedApp)
      .get('/api/summary')
      .auth('finops', 'wrong-password');
    expect(response.status).toBe(401);
  });

  it('does not start a remote dashboard without credentials', async () => {
    process.env = { ...process.env, ...validEnv, DASHBOARD_HOST: '0.0.0.0' };
    resetConfig();
    await expect(startDashboardServer({
      host: '0.0.0.0',
      port: 0,
      subscriptionId: 'sub-id',
    })).rejects.toThrow('Remote dashboard binding requires');
  });

  it('rate-limits the static asset fallback after 120 requests', async () => {
    const isolatedApp = makeApp();
    const promises = Array.from({ length: 122 }, () =>
      request(isolatedApp).get('/some-spa-route'),
    );
    const responses = await Promise.all(promises);
    const limited = responses.filter((r) => r.status === 429);
    expect(limited.length).toBeGreaterThan(0);
  });

  it('rate-limits API endpoints after 300 requests from the same source', async () => {
    const isolatedApp = makeApp();
    const promises = Array.from({ length: 302 }, () =>
      request(isolatedApp).get('/api/summary'),
    );
    const responses = await Promise.all(promises);
    const limited = responses.filter((r) => r.status === 429);
    expect(limited.length).toBeGreaterThan(0);
  });

  it('starts the dashboard server with graceful shutdown hooks', async () => {
    process.env = { ...process.env, ...validEnv, DASHBOARD_HOST: '127.0.0.1', DASHBOARD_USERNAME: undefined, DASHBOARD_PASSWORD: undefined };
    resetConfig();
    const server = await startDashboardServer({
      port: 0,
      subscriptionId: 'sub-id',
      publicDir: path.resolve(__dirname, '../../src/dashboard/public'),
      costAnalyzer: {
        queryCosts: vi.fn(async () => mockCostSummary),
      } as never,
      resourceDetector: {
        detectAll: vi.fn(async () => mockIdleResources),
      } as never,
      optimizer: {
        generateRecommendations: vi.fn(async () => mockRecommendations),
      } as never,
    });
    expect(server.listening).toBe(true);
    expect(server.address()).toMatchObject({ address: '127.0.0.1' });
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  });

  it('rejects a second server binding on an already occupied port', async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const address = blocker.address();
    const occupiedPort = typeof address === 'object' && address ? address.port : 0;

    process.env = { ...process.env, ...validEnv, DASHBOARD_HOST: '127.0.0.1', DASHBOARD_USERNAME: undefined, DASHBOARD_PASSWORD: undefined };
    resetConfig();

    await expect(
      startDashboardServer({
        port: occupiedPort,
        subscriptionId: 'sub-id',
        publicDir: path.resolve(__dirname, '../../src/dashboard/public'),
        costAnalyzer: { queryCosts: vi.fn(async () => mockCostSummary) } as never,
        resourceDetector: { detectAll: vi.fn(async () => mockIdleResources) } as never,
        optimizer: { generateRecommendations: vi.fn(async () => mockRecommendations) } as never,
      }),
    ).rejects.toThrow();

    await new Promise<void>((resolve, reject) => blocker.close((e) => (e ? reject(e) : resolve())));
  });
});
