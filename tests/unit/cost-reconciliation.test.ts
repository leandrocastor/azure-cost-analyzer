import { describe, expect, it } from 'vitest';

import type { IdleResource } from '@/models';
import type { ResourceCostLedger } from '@/services/cost-analyzer';
import { CostReconciliationService } from '@/services/cost-reconciliation';

const buildIdle = (overrides: Partial<IdleResource> = {}): IdleResource => ({
  resource: {
    id: '/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Web/sites/app-free',
    name: 'app-free',
    type: 'Microsoft.Web/sites',
    resourceGroup: 'rg',
    location: 'brazilsouth',
    sku: 'F1',
    tags: {},
    status: 'Succeeded',
  },
  reason: 'Volume de requisições muito baixo',
  idleScore: 70,
  estimatedMonthlySavings: 120,
  metrics: [],
  evidence: {
    observationWindowDays: 7,
    dataPoints: 168,
    metrics: [],
    savingsBasis: 'retail-price',
    savingsBasisDetail: 'Preço de lista.',
    confidence: 'high',
  },
  ...overrides,
});

const ledgerFor = (
  resourceId: string,
  monthly: Record<string, number>,
  months: string[],
): ResourceCostLedger => ({
  currency: 'BRL',
  months,
  completeMonths: months,
  resources: { [resourceId.toLowerCase()]: monthly },
});

describe('CostReconciliationService', () => {
  const service = new CostReconciliationService();

  it('reconciles shared-plan charges instead of treating a free site meter as the billing unit', () => {
    const idle = buildIdle();
    const planId = '/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Web/serverFarms/plan';
    idle.resource.billingResourceIds = [planId, planId.toUpperCase()];
    const result = service.reconcile([idle], ledgerFor(planId, { '2026-09': 50 }, ['2026-09']));
    expect(result.idleResources[0]?.estimatedMonthlySavings).toBe(50);
    expect(result.idleResources[0]?.evidence?.billed?.monthly).toEqual({ '2026-09': 50 });
  });

  it('keeps a stopped VM opportunity when its disks are billed, and does not accept a partial disk ledger', () => {
    const idle = buildIdle();
    idle.resource.billingResourceIds = ['disk-a', 'disk-b'];
    const data: ResourceCostLedger = {
      currency: 'BRL', months: ['2026-09'], completeMonths: ['2026-09'],
      resources: { 'disk-a': { '2026-09': 20 }, 'disk-b': { '2026-09': 30 } },
    };
    expect(service.reconcile([idle], data).idleResources[0]?.estimatedMonthlySavings).toBe(50);
    delete data.resources['disk-b'];
    expect(service.reconcile([idle], data).idleResources[0]?.evidence?.savingsBasis).not.toBe('observed-cost');
  });

  it('records only months with observed costs for every billing unit', () => {
    const idle = buildIdle();
    idle.resource.billingResourceIds = ['disk-a', 'disk-b'];
    const data: ResourceCostLedger = {
      currency: 'BRL', months: ['2026-07', '2026-08', '2026-09'], completeMonths: ['2026-09'],
      resources: {
        'disk-a': { '2026-07': 50, '2026-08': -5, '2026-09': 20 },
        'disk-b': { '2026-08': 10, '2026-09': 30 },
      },
    };
    const billed = service.reconcile([idle], data).idleResources[0]?.evidence?.billed;
    expect(billed?.monthly).toEqual({ '2026-08': 5, '2026-09': 50 });
    expect(billed?.observedNonNegativeMonths).toEqual(['2026-09']);
  });

  it('does not cap an estimate when a billing unit lacks a cost in the latest month', () => {
    const idle = buildIdle();
    idle.resource.billingResourceIds = ['disk-a', 'disk-b'];
    const data: ResourceCostLedger = {
      currency: 'BRL', months: ['2026-08', '2026-09'], completeMonths: ['2026-09'],
      resources: { 'disk-a': { '2026-09': 20 }, 'disk-b': { '2026-08': 30 } },
    };
    const result = service.reconcile([idle], data).idleResources[0]!;
    expect(result.estimatedMonthlySavings).toBe(120);
    expect(result.evidence?.billed).toBeUndefined();
    expect(result.evidence?.caveat).toContain('Faltam custos observados');
  });

  it('does not infer free resources from missing historical charges', () => {
    const idle = buildIdle();
    const ledger = ledgerFor(idle.resource.id, { '2026-06': 0, '2026-07': 0 }, ['2026-06', '2026-07']);

    const result = service.reconcile([idle], ledger);

    expect(result.idleResources).toHaveLength(1);
    expect(result.discarded).toHaveLength(0);
    expect(result.idleResources[0]?.evidence?.caveat).toContain('não comprova');
  });

  it('treats residual fractions of a cent as no billing at all', () => {
    const idle = buildIdle();
    const ledger = ledgerFor(idle.resource.id, { '2026-06': 0.004, '2026-07': 0.001 }, ['2026-06', '2026-07']);

    const result = service.reconcile([idle], ledger);

    expect(result.idleResources[0]?.estimatedMonthlySavings).toBe(120);
    expect(result.idleResources[0]?.evidence?.caveat).toContain('não comprova');
  });

  it('does not infer stopped billing from an earlier month without charges', () => {
    const idle = buildIdle({ estimatedMonthlySavings: 300 });
    const ledger = ledgerFor(idle.resource.id, { '2026-05': 210.5, '2026-06': 0, '2026-07': 0 }, [
      '2026-05',
      '2026-06',
      '2026-07',
    ]);

    const result = service.reconcile([idle], ledger);
    const [reconciled] = result.idleResources;

    expect(result.stopped).toHaveLength(0);
    expect(reconciled?.estimatedMonthlySavings).toBe(300);
    expect(reconciled?.evidence?.caveat).toContain('não comprova');
  });

  it('caps the estimate at the cost actually billed in the latest month', () => {
    const idle = buildIdle({ estimatedMonthlySavings: 596.34 });
    const ledger = ledgerFor(idle.resource.id, { '2026-06': 90, '2026-07': 88.4 }, ['2026-06', '2026-07']);

    const result = service.reconcile([idle], ledger);
    const [reconciled] = result.idleResources;

    expect(reconciled?.estimatedMonthlySavings).toBe(88.4);
    expect(reconciled?.evidence?.savingsBasis).toBe('observed-cost');
    expect(reconciled?.evidence?.savingsBasisDetail).toContain('limitada ao custo realmente faturado');
  });

  it('keeps an estimate that is already below the billed cost', () => {
    const idle = buildIdle({ estimatedMonthlySavings: 40 });
    const ledger = ledgerFor(idle.resource.id, { '2026-07': 500 }, ['2026-07']);

    const result = service.reconcile([idle], ledger);
    const [reconciled] = result.idleResources;

    expect(reconciled?.estimatedMonthlySavings).toBe(40);
    expect(reconciled?.evidence?.savingsBasis).toBe('retail-price');
  });

  it('attaches the billed cost as an auditable metric', () => {
    const idle = buildIdle({ estimatedMonthlySavings: 10 });
    const ledger = ledgerFor(idle.resource.id, { '2026-07': 33.75 }, ['2026-07']);

    const [reconciled] = service.reconcile([idle], ledger).idleResources;

    expect(reconciled?.evidence?.metrics).toContainEqual({
      label: 'Custo faturado em julho de 2026',
      value: 33.75,
      unit: 'BRL',
    });
  });

  it('flags findings absent from the cost data as unverified instead of dropping them', () => {
    const idle = buildIdle({ estimatedMonthlySavings: 75 });
    const ledger = ledgerFor('/subscriptions/sub/providers/other', { '2026-07': 10 }, ['2026-07']);

    const [reconciled] = service.reconcile([idle], ledger).idleResources;

    expect(reconciled?.estimatedMonthlySavings).toBe(75);
    expect(reconciled?.evidence?.confidence).toBe('medium');
    expect(reconciled?.evidence?.caveat).toContain('Não foi possível localizar cobranças');
  });

  it('matches resource IDs regardless of casing differences between Azure APIs', () => {
    const idle = buildIdle({ estimatedMonthlySavings: 500 });
    const ledger = ledgerFor(idle.resource.id.toUpperCase(), { '2026-07': 12 }, ['2026-07']);

    const [reconciled] = service.reconcile([idle], ledger).idleResources;

    expect(reconciled?.estimatedMonthlySavings).toBe(12);
  });

  it('marks findings unverified when there is no complete month', () => {
    const idle = buildIdle();
    const ledger: ResourceCostLedger = { currency: 'BRL', months: [], resources: {} };

    const result = service.reconcile([idle], ledger);

    expect(result.idleResources[0]?.estimatedMonthlySavings).toBe(idle.estimatedMonthlySavings);
    expect(result.idleResources[0]?.evidence?.caveat).toContain('Nenhum mês completo');
    expect(result.discarded).toHaveLength(0);
  });

  it('uses the last complete month rather than the open month', () => {
    const idle = buildIdle({ estimatedMonthlySavings: 200 });
    const ledger = {
      ...ledgerFor(idle.resource.id, { '2026-06': 100, '2026-07': 10 }, ['2026-06', '2026-07']),
      completeMonths: ['2026-06'],
    };
    const [reconciled] = service.reconcile([idle], ledger).idleResources;
    expect(reconciled?.estimatedMonthlySavings).toBe(100);
    expect(reconciled?.evidence?.billed?.latestMonth).toBe('2026-06');
  });
});
