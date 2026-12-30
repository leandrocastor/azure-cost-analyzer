import path from 'node:path';

import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';

import { CostAnalyzerService } from '@/services/cost-analyzer';
import { OptimizerService } from '@/services/optimizer';
import { ResourceDetectorService } from '@/services/resource-detector';
import { CashCaptureService } from '@/services/cash-capture';

const costsQuerySchema = z.object({
  period: z.coerce.number().int().min(1).max(12).default(3),
  groupBy: z.enum(['service', 'resource-group', 'location', 'tags']).default('service'),
});

export type DashboardDependencies = {
  costAnalyzer: CostAnalyzerService;
  resourceDetector: ResourceDetectorService;
  optimizer: OptimizerService;
  subscriptionId: string;
  publicDir: string;
  cacheTtlMinutes?: number;
};

const staticRateLimit = rateLimit({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many requests for dashboard assets' },
});

/**
 * Creates the HTTP routes used by the dashboard API and static frontend.
 */
export const createDashboardRouter = (dependencies: DashboardDependencies): Router => {
  const router = Router();
  const ttlMs = Math.max(1, dependencies.cacheTtlMinutes ?? 15) * 60_000;
  let idleCache: { expiresAt: number; value: Awaited<ReturnType<ResourceDetectorService['detectAll']>> } | undefined;
  let idleInFlight: Promise<Awaited<ReturnType<ResourceDetectorService['detectAll']>>> | undefined;
  let recommendationCache: { expiresAt: number; idleIds: string[]; value: Awaited<ReturnType<OptimizerService['generateRecommendations']>> } | undefined;
  let recommendationInFlight: Promise<Awaited<ReturnType<OptimizerService['generateRecommendations']>>> | undefined;
  const costCache = new Map<string, { expiresAt: number; value: Awaited<ReturnType<CostAnalyzerService['queryCosts']>> }>();

  const getIdleResources = (): Promise<Awaited<ReturnType<ResourceDetectorService['detectAll']>>> => {
    const now = Date.now();
    if (idleCache && idleCache.expiresAt > now) return Promise.resolve(idleCache.value);
    if (idleInFlight) return idleInFlight;
    idleInFlight = dependencies.resourceDetector.detectAll()
      .then((value) => {
        idleCache = { expiresAt: Date.now() + ttlMs, value };
        idleInFlight = undefined;
        return value;
      })
      .catch((error) => {
        idleInFlight = undefined;
        throw error;
      });
    return idleInFlight;
  };

  const getRecommendations = async (
    idleResources: Awaited<ReturnType<ResourceDetectorService['detectAll']>>,
  ): Promise<Awaited<ReturnType<OptimizerService['generateRecommendations']>>> => {
    const idleIds = idleResources.map((resource) => resource.resource.id).sort();
    const now = Date.now();
    if (recommendationCache &&
      recommendationCache.expiresAt > now &&
      JSON.stringify(recommendationCache.idleIds) === JSON.stringify(idleIds)) {
      return recommendationCache.value;
    }
    if (recommendationInFlight) return recommendationInFlight;
    recommendationInFlight = dependencies.optimizer.generateRecommendations(idleResources)
      .then((value) => {
        recommendationCache = { expiresAt: Date.now() + ttlMs, idleIds, value };
        recommendationInFlight = undefined;
        return value;
      })
      .catch((error) => {
        recommendationInFlight = undefined;
        throw error;
      });
    return recommendationInFlight;
  };

  const getCosts = async (
    key: string,
    load: () => Promise<Awaited<ReturnType<CostAnalyzerService['queryCosts']>>>,
  ): Promise<Awaited<ReturnType<CostAnalyzerService['queryCosts']>>> => {
    const now = Date.now();
    const cached = costCache.get(key);
    if (cached && cached.expiresAt > now) return cached.value;
    const value = await load();
    costCache.set(key, { expiresAt: now + ttlMs, value });
    return value;
  };

  router.get('/api/dashboard', async (_request, response, next) => {
    try {
      const now = new Date();
      const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
        .toISOString().slice(0, 10);
      const end = now.toISOString().slice(0, 10);
      const [costs, locationResult, idleResources] = await Promise.all([
        getCosts(
          `${dependencies.subscriptionId}|${start}|${end}|service`,
          () => dependencies.costAnalyzer.queryCosts(dependencies.subscriptionId, start, end, 'service'),
        ),
        getCosts(
          `${dependencies.subscriptionId}|${start}|${end}|location`,
          () => dependencies.costAnalyzer.queryCosts(dependencies.subscriptionId, start, end, 'location'),
        ).then((value) => ({ value }), () => ({ value: undefined })),
        getIdleResources(),
      ]);
      const recommendations = await getRecommendations(idleResources);
      const warnings = [...(dependencies.resourceDetector.getDetectionWarnings?.() ?? [])];
      if (!locationResult.value) warnings.push('Cost breakdown by location is unavailable.');
      response.json({
        warnings,
        costs,
        byLocation: locationResult.value?.byLocation ?? {},
        idleResources,
        recommendations,
        // The dashboard's default detector uses USD retail pricing, independently
        // of the currency returned by Cost Management.
        estimateCurrency: 'USD',
        cashCapture: new CashCaptureService().build(
          recommendations, idleResources, now.toISOString(), 'USD',
        ),
      });
    } catch (error: unknown) {
      next(error);
    }
  });

  router.get('/api/costs', async (request, response, next) => {
    try {
      const query = costsQuerySchema.parse(request.query);
      const endDate = new Date();
      const startDate = new Date(Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth() - (query.period - 1), 1));
      const start = startDate.toISOString().slice(0, 10);
      const end = endDate.toISOString().slice(0, 10);
      const summary = await getCosts(
        `${dependencies.subscriptionId}|${start}|${end}|${query.groupBy}`,
        () => dependencies.costAnalyzer.queryCosts(dependencies.subscriptionId, start, end, query.groupBy),
      );
      response.json(summary);
    } catch (error: unknown) {
      next(error);
    }
  });

  router.get('/api/resources/idle', async (_request, response, next) => {
    try {
      const idleResources = await getIdleResources();
      response.set('X-Analysis-Partial', String((dependencies.resourceDetector.getDetectionWarnings?.() ?? []).length > 0));
      response.json(idleResources);
    } catch (error: unknown) {
      next(error);
    }
  });

  router.get('/api/recommendations', async (_request, response, next) => {
    try {
      const idleResources = await getIdleResources();
      response.set('X-Analysis-Partial', String((dependencies.resourceDetector.getDetectionWarnings?.() ?? []).length > 0));
      response.json(await getRecommendations(idleResources));
    } catch (error: unknown) {
      next(error);
    }
  });

  router.get('/api/summary', async (_request, response, next) => {
    try {
      const now = new Date();
      const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);
      const end = now.toISOString().slice(0, 10);
      const [costs, idleResources] = await Promise.all([
        getCosts(
          `${dependencies.subscriptionId}|${start}|${end}|service`,
          () => dependencies.costAnalyzer.queryCosts(dependencies.subscriptionId, start, end, 'service'),
        ),
        getIdleResources(),
      ]);
      const recommendations = await getRecommendations(idleResources);
      response.json({
        warnings: dependencies.resourceDetector.getDetectionWarnings?.() ?? [],
        totalCost: costs.totalAmount,
        currency: costs.currency,
        estimateCurrency: 'USD',
        idleResourceCount: idleResources.length,
        recommendationCount: recommendations.length,
        annualSavingsOpportunity: recommendations.reduce((sum, item) => sum + item.annualSavings, 0),
        cashCapture: new CashCaptureService().build(
          recommendations, idleResources, new Date().toISOString(), 'USD',
        ),
      });
    } catch (error: unknown) {
      next(error);
    }
  });

  router.get('*', staticRateLimit, (_request, response) => {
    response.sendFile(path.join(dependencies.publicDir, 'index.html'));
  });

  return router;
};
