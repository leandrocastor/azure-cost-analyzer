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

  router.get('/api/dashboard', async (_request, response, next) => {
    try {
      const now = new Date();
      const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
        .toISOString().slice(0, 10);
      const end = now.toISOString().slice(0, 10);
      const [costs, locationResult, idleResources] = await Promise.all([
        dependencies.costAnalyzer.queryCosts(dependencies.subscriptionId, start, end, 'service'),
        dependencies.costAnalyzer.queryCosts(dependencies.subscriptionId, start, end, 'location')
          .then((value) => ({ value }), () => ({ value: undefined })),
        dependencies.resourceDetector.detectAll(),
      ]);
      const recommendations = await dependencies.optimizer.generateRecommendations(idleResources);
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
      const summary = await dependencies.costAnalyzer.queryCosts(
        dependencies.subscriptionId,
        startDate.toISOString().slice(0, 10),
        endDate.toISOString().slice(0, 10),
        query.groupBy,
      );
      response.json(summary);
    } catch (error: unknown) {
      next(error);
    }
  });

  router.get('/api/resources/idle', async (_request, response, next) => {
    try {
      const idleResources = await dependencies.resourceDetector.detectAll();
      response.set('X-Analysis-Partial', String((dependencies.resourceDetector.getDetectionWarnings?.() ?? []).length > 0));
      response.json(idleResources);
    } catch (error: unknown) {
      next(error);
    }
  });

  router.get('/api/recommendations', async (_request, response, next) => {
    try {
      const idleResources = await dependencies.resourceDetector.detectAll();
      response.set('X-Analysis-Partial', String((dependencies.resourceDetector.getDetectionWarnings?.() ?? []).length > 0));
      response.json(await dependencies.optimizer.generateRecommendations(idleResources));
    } catch (error: unknown) {
      next(error);
    }
  });

  router.get('/api/summary', async (_request, response, next) => {
    try {
      const [costs, idleResources] = await Promise.all([
        dependencies.costAnalyzer.queryCosts(
          dependencies.subscriptionId,
          new Date(new Date().setUTCDate(1)).toISOString().slice(0, 10),
          new Date().toISOString().slice(0, 10),
          'service',
        ),
        dependencies.resourceDetector.detectAll(),
      ]);
      const recommendations = await dependencies.optimizer.generateRecommendations(idleResources);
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
