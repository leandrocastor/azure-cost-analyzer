import type { CostSummary, IdleResource, Recommendation, Resource, WafCheck } from '@/models';
import { WafScorecardService } from '@/services/waf-scorecard';
import { mockRecommendations } from '../fixtures/mock-data';

const buildResource = (overrides: Partial<Resource> = {}): Resource => ({
  id: `/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/${overrides.name ?? 'vm'}`,
  name: 'vm',
  type: 'Microsoft.Compute/virtualMachines',
  resourceGroup: 'rg',
  location: 'brazilsouth',
  sku: 'Standard_D2s_v3',
  tags: {},
  status: 'Succeeded',
  ...overrides,
});

const buildIdle = (overrides: Partial<IdleResource> = {}): IdleResource => ({
  resource: buildResource(),
  reason: 'CPU baixa',
  idleScore: 90,
  estimatedMonthlySavings: 100,
  metrics: [],
  ...overrides,
});

const buildCosts = (overrides: Partial<CostSummary> = {}): CostSummary => ({
  period: '2026-06..2026-08',
  totalAmount: 10_000,
  currency: 'BRL',
  byService: { Compute: 6000, Storage: 4000 },
  byResourceGroup: { rg: 10_000 },
  byLocation: {},
  ...overrides,
});

const findCheck = (service: WafScorecardService, id: string, input: Parameters<WafScorecardService['evaluate']>[0]): WafCheck | undefined =>
  service.evaluate(input).checks.find((check) => check.id === id);

describe('WafScorecardService', () => {
  const service = new WafScorecardService();

  const baseInput = {
    costs: buildCosts(),
    idleResources: [] as IdleResource[],
    recommendations: [] as Recommendation[],
    resources: [] as Resource[],
    subscriptionCount: 1,
    detectorCoverageComplete: true,
  };

  it('does not score a seemingly clean tenant when controls lack evidence', () => {
    const result = service.evaluate({
      ...baseInput,
      resources: [buildResource({ tags: { owner: 'leandro', environment: 'prod' } })],
    });

    expect(result.score).toBeNull();
    expect(result.grade).toBeNull();
    expect(result.checks.find((check) => check.id === 'rightsizing')?.status).toBe('not-applicable');
    expect(result.checks.find((check) => check.id === 'actionability')?.status).toBe('not-applicable');
  });

  it('penalizes a tenant where waste is a large share of the spend', () => {
    const result = service.evaluate({
      ...baseInput,
      costs: buildCosts({ period: '2026-01-01..2026-01-31', totalAmount: 1000 }),
      idleResources: [buildIdle({
        estimatedMonthlySavings: 500,
        evidence: {
          observationWindowDays: 7, dataPoints: 1, metrics: [], savingsBasis: 'observed-cost',
          savingsBasisDetail: 'Custo histórico.', confidence: 'medium',
          billed: {
            observedTotal: 500, currency: 'BRL', monthly: { '2026-01': 500 },
            latestMonth: '2026-01', lastMonthWithCost: '2026-01', billingStopped: false,
          },
        },
      })],
    });

    const check = result.checks.find((item) => item.id === 'waste-ratio');
    expect(check?.status).toBe('fail');
    expect(check?.evidence).toContain('50,0%');
  });

  it('does not divide monthly estimates by a multi-month total', () => {
    const check = findCheck(service, 'waste-ratio', {
      ...baseInput,
      costs: buildCosts({ period: '2026-01-01..2026-03-31', totalAmount: 3000 }),
      idleResources: [buildIdle()],
    });
    expect(check?.status).toBe('not-applicable');
  });

  it('keeps the waste check applicable only when costs are known', () => {
    const check = findCheck(service, 'waste-ratio', {
      ...baseInput,
      costs: buildCosts({ totalAmount: 0, byService: {} }),
    });

    expect(check?.status).toBe('not-applicable');
  });

  it('does not assign a grade when checks are not evaluated', () => {
    const withoutCosts = service.evaluate({
      ...baseInput,
      costs: buildCosts({ totalAmount: 0, byService: {} }),
    });

    expect(withoutCosts.score).toBeNull();
    expect(withoutCosts.grade).toBeNull();
    expect(withoutCosts.checks.some((check) => check.status === 'not-applicable')).toBe(true);
  });

  it('suppresses detector-dependent checks and overall grade when collection is partial', () => {
    const result = service.evaluate({
      ...baseInput,
      resources: [buildResource({ tags: { owner: 'team', environment: 'prod' } })],
      detectorCoverageComplete: false,
    });
    for (const id of ['waste-ratio', 'orphaned-resources', 'ownership-tagging', 'environment-tagging', 'rightsizing', 'actionability']) {
      expect(result.checks.find((check) => check.id === id)).toMatchObject({
        status: 'not-applicable',
        evidence: expect.stringContaining('incompleta'),
      });
    }
    expect(result.score).toBeNull();
    expect(result.grade).toBeNull();
  });

  it('does not assume detector coverage when it is unspecified', () => {
    const result = service.evaluate({
      costs: baseInput.costs,
      idleResources: [],
      recommendations: [],
      resources: [],
      subscriptionCount: 1,
    });
    expect(result.checks.find((check) => check.id === 'orphaned-resources')?.status).toBe('not-applicable');
    expect(result.grade).toBeNull();
  });

  it('scores only when every control is evaluated', () => {
    const result = service.evaluate({
      ...baseInput,
      costs: buildCosts({ period: '2026-01-01..2026-01-31' }),
      resources: [buildResource({ tags: { owner: 'team', environment: 'prod' } })],
      recommendations: mockRecommendations,
      idleResources: [buildIdle({
        metrics: [{ resourceId: 'x', metricName: 'CPU', value: 2, unit: 'Percent', timestamp: '2026-01-01T00:00:00Z' }],
        evidence: {
          observationWindowDays: 7, dataPoints: 1, metrics: [], savingsBasis: 'observed-cost',
          savingsBasisDetail: 'Custo histórico.', confidence: 'medium',
          billed: {
            observedTotal: 100, currency: 'BRL', monthly: { '2026-01': 100 },
            latestMonth: '2026-01', lastMonthWithCost: '2026-01', billingStopped: false,
          },
        },
      })],
    });
    expect(result.checks.every((check) => check.status !== 'not-applicable')).toBe(true);
    expect(result.score).not.toBeNull();
    expect(result.grade).not.toBeNull();
  });

  it('measures owner tag coverage across the whole estate', () => {
    const check = findCheck(service, 'ownership-tagging', {
      ...baseInput,
      resources: [
        buildResource({ name: 'a', tags: { owner: 'leandro' } }),
        buildResource({ name: 'b', tags: {} }),
      ],
    });

    expect(check?.status).toBe('partial');
    expect(check?.evidence).toContain('50%');
  });

  it('honors custom owner tag keys', () => {
    const check = findCheck(service, 'ownership-tagging', {
      ...baseInput,
      ownerTagKeys: ['squad'],
      resources: [buildResource({ tags: { squad: 'plataforma' } })],
    });

    expect(check?.status).toBe('pass');
  });

  it('does not count empty tags as ownership or environment coverage', () => {
    const input = {
      ...baseInput,
      resources: [buildResource({ tags: { owner: '   ', environment: '' } })],
    };
    expect(findCheck(service, 'ownership-tagging', input)).toMatchObject({
      status: 'fail', evidence: expect.stringContaining('0%'),
    });

    expect(findCheck(service, 'environment-tagging', input)).toMatchObject({
      status: 'fail', evidence: expect.stringContaining('0%'),
    });
  });

  it('uses the same default owner tags as governance', () => {
    const input = {
      ...baseInput,
      resources: [buildResource({ tags: { responsavel: 'plataforma' } })],
    };
    expect(findCheck(service, 'ownership-tagging', input)?.status).toBe('pass');
  });

  it('flags orphaned resources that keep being billed', () => {
    const check = findCheck(service, 'orphaned-resources', {
      ...baseInput,
      idleResources: [
        buildIdle({ resource: buildResource({ name: 'd1', type: 'Microsoft.Compute/disks' }) }),
      ],
    });

    expect(check?.status).toBe('partial');
    expect(check?.evidence).toContain('1 recurso');
  });

  it('flags underused resources backed by telemetry', () => {
    const check = findCheck(service, 'rightsizing', {
      ...baseInput,
      idleResources: [
        buildIdle({
          metrics: [{ resourceId: 'x', metricName: 'Percentage CPU', value: 2, unit: 'Percent', timestamp: '2026-01-01T00:00:00Z' }],
        }),
      ],
    });

    expect(check?.status).toBe('partial');
  });

  it('reports concentrated spend as an optimization target', () => {
    const check = findCheck(service, 'spend-concentration', {
      ...baseInput,
      costs: buildCosts({ byService: { Compute: 9000, Storage: 1000 } }),
    });

    expect(check?.status).toBe('partial');
    expect(check?.evidence).toContain('Compute');
  });

  it('retains failed controls even when the overall grade cannot be evaluated', () => {
    const poor = service.evaluate({
      ...baseInput,
      costs: buildCosts({ totalAmount: 1000, byService: { Compute: 1000 } }),
      idleResources: Array.from({ length: 6 }, (_, index) =>
        buildIdle({
          resource: buildResource({ name: `d${index}`, type: 'Microsoft.Compute/disks' }),
          estimatedMonthlySavings: 100,
        }),
      ),
      resources: [buildResource({ tags: {} })],
    });

    expect(poor.score).toBeNull();
    expect(poor.grade).toBeNull();
    expect(poor.checks.find((check) => check.id === 'orphaned-resources')?.status).toBe('fail');
    expect(poor.checks.find((check) => check.id === 'ownership-tagging')?.status).toBe('fail');
  });

  it('always reports every check with its evidence', () => {
    const result = service.evaluate(baseInput);

    expect(result.checks.length).toBeGreaterThanOrEqual(8);
    for (const check of result.checks) {
      expect(check.evidence.length).toBeGreaterThan(0);
      expect(check.recommendation.length).toBeGreaterThan(0);
      expect(check.code).toMatch(/^CO:\d+$/);
    }
  });

  it('records when the evaluation ran so runs can be compared', () => {
    const result = service.evaluate(baseInput);
    expect(Number.isNaN(Date.parse(result.evaluatedAt))).toBe(false);
  });
});
