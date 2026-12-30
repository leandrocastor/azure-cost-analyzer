import type { Resource } from '@/models';
import type { ResourceCostLedger } from '@/services/cost-analyzer';
import { UnitEconomicsService } from '@/services/unit-economics';

const buildResource = (overrides: Partial<Resource> = {}): Resource => ({
  id: '/subscriptions/sub/resourceGroups/rg-a/providers/Microsoft.Compute/virtualMachines/vm-1',
  name: 'vm-1',
  type: 'Microsoft.Compute/virtualMachines',
  resourceGroup: 'rg-a',
  location: 'brazilsouth',
  sku: 'Standard_D2s_v3',
  tags: {},
  status: 'Succeeded',
  ...overrides,
});

const buildLedger = (entries: [string, number][]): ResourceCostLedger => ({
  currency: 'BRL',
  months: ['2026-08'],
  completeMonths: ['2026-08'],
  resources: Object.fromEntries(entries.map(([id, amount]) => [id.toLowerCase(), { '2026-08': amount }])),
});

describe('UnitEconomicsService', () => {
  it('uses the last complete month and omits the report if none is available', () => {
    const resource = buildResource({ id: 'r1', tags: { app: 'checkout' } });
    const ledger: ResourceCostLedger = {
      currency: 'BRL', months: ['2026-07', '2026-08'], completeMonths: ['2026-07'],
      resources: { r1: { '2026-07': 100, '2026-08': 10 } },
    };
    const service = new UnitEconomicsService();
    expect(service.build([resource], ledger)?.taggedMonthlyCost).toBe(100);
    expect(service.build([resource], { ...ledger, completeMonths: [] })).toBeUndefined();
  });

  it('groups real billed cost by the first tag key actually used in the estate', () => {
    const resources = [
      buildResource({ id: 'r1', name: 'vm-1', tags: { app: 'checkout' } }),
      buildResource({ id: 'r2', name: 'vm-2', tags: { app: 'checkout' } }),
      buildResource({ id: 'r3', name: 'vm-3', tags: { app: 'billing' } }),
    ];
    const ledger = buildLedger([
      ['r1', 100],
      ['r2', 50],
      ['r3', 30],
    ]);

    const report = new UnitEconomicsService().build(resources, ledger);

    expect(report?.groupTagKey).toBe('app');
    expect(report?.entries[0]?.key).toBe('checkout');
    expect(report?.entries[0]?.monthlyCost).toBe(150);
    expect(report?.entries[1]?.key).toBe('billing');
  });

  it('accumulates cost from resources without the tag as untagged, not invented', () => {
    const resources = [
      buildResource({ id: 'r1', name: 'vm-1', tags: { app: 'checkout' } }),
      buildResource({ id: 'r2', name: 'vm-2', tags: {} }),
    ];
    const ledger = buildLedger([
      ['r1', 100],
      ['r2', 40],
    ]);

    const report = new UnitEconomicsService().build(resources, ledger);

    expect(report?.untaggedMonthlyCost).toBe(40);
    expect(report?.untaggedResourceCount).toBe(1);
    expect(report?.taggedMonthlyCost).toBe(100);
  });

  it('distinguishes missing monthly rows from an explicitly observed zero', () => {
    const resources = [
      buildResource({ id: 'zero', tags: { app: 'observed' } }),
      buildResource({ id: 'missing', tags: { app: 'unknown' } }),
      buildResource({ id: 'old', tags: {} }),
    ];
    const ledger: ResourceCostLedger = {
      currency: 'BRL', months: ['2026-07', '2026-08'], completeMonths: ['2026-08'],
      resources: { zero: { '2026-08': 0 }, old: { '2026-07': 50 } },
    };
    const report = new UnitEconomicsService().build(resources, ledger);
    expect(report?.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'observed', monthlyCost: 0, billedResourceCount: 1 }),
      expect.objectContaining({ key: 'unknown', monthlyCost: null, billedResourceCount: 0 }),
    ]));
    expect(report).toMatchObject({
      taggedMonthlyCost: 0, untaggedMonthlyCost: null, missingCostResourceCount: 2,
      ledgerQueriesComplete: false, month: '2026-08',
    });
  });

  it('preserves negative adjustments and does not calculate misleading shares', () => {
    const resources = [
      buildResource({ id: 'r1', tags: { app: 'checkout' } }),
      buildResource({ id: 'r2', tags: { app: 'billing' } }),
      buildResource({ id: 'r3', tags: {} }),
    ];
    const report = new UnitEconomicsService().build(
      resources,
      buildLedger([['r1', 10.001], ['r2', -2], ['r3', -1]]),
      { ledgerQueriesComplete: true },
    );
    expect(report?.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'checkout', monthlyCost: 10.001, shareOfTaggedTotal: null }),
      expect.objectContaining({ key: 'billing', monthlyCost: -2, shareOfTaggedTotal: null }),
    ]));
    expect(report?.taggedMonthlyCost).toBeCloseTo(8.001);
    expect(report?.untaggedMonthlyCost).toBe(-1);
    expect(report?.ledgerMonthlyCost).toBeCloseTo(7.001);
    expect(report?.ledgerQueriesComplete).toBe(true);
  });

  it('deduplicates case-insensitive inventory IDs and separates conflicting tags and unmatched costs', () => {
    const resources = [
      buildResource({ id: 'RESOURCE-A', tags: { app: 'checkout' } }),
      buildResource({ id: 'resource-a', tags: { app: 'checkout' } }),
      buildResource({ id: 'resource-b', tags: { app: 'billing' } }),
      buildResource({ id: 'RESOURCE-B', tags: { app: 'other' } }),
      buildResource({ id: 'resource-c', tags: { app: 'unknown' } }),
    ];
    const report = new UnitEconomicsService().build(
      resources,
      buildLedger([['resource-a', 10], ['resource-b', 20], ['resource-d', 30]]),
    );
    expect(report).toMatchObject({
      taggedMonthlyCost: 10,
      missingCostResourceCount: 1,
      conflictingTagResourceCount: 1,
      conflictingTagBilledCost: 20,
      unmatchedBilledResourceCount: 1,
      unmatchedBilledCost: 30,
      ledgerMonthlyCost: 60,
    });
    expect(report?.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'checkout', monthlyCost: 10, resourceCount: 1 }),
      expect.objectContaining({ key: 'unknown', monthlyCost: null }),
    ]));
    expect(report?.entries.some((entry) => entry.key === 'billing' || entry.key === 'other')).toBe(false);
  });

  it('fails closed on duplicate or invalid ledger values rather than double counting', () => {
    const resources = [buildResource({ id: 'r1', tags: { app: 'a' } })];
    const ledger = buildLedger([['r1', 10]]);
    ledger.resources.R1 = { '2026-08': 10 };
    expect(() => new UnitEconomicsService().build(resources, ledger)).toThrow('Duplicate resource cost ID');
    delete ledger.resources.R1;
    ledger.resources.r1!['2026-08'] = NaN;
    expect(() => new UnitEconomicsService().build(resources, ledger)).toThrow('Invalid resource cost');
  });

  it('keeps all observed groups in totals even when the display is limited', () => {
    const resources = Array.from({ length: 16 }, (_, index) =>
      buildResource({ id: `r${index}`, tags: { app: `app-${index}` } }),
    );
    const ledger = buildLedger(resources.map((resource, index) => [resource.id, index + 1]));
    const report = new UnitEconomicsService().build(resources, ledger);
    expect(report?.entries).toHaveLength(15);
    expect(report?.totalGroups).toBe(16);
    expect(report?.taggedMonthlyCost).toBe(136);
    expect(report?.ledgerMonthlyCost).toBe(136);
    expect(report?.entries.some((entry) => entry.key === 'app-0')).toBe(false);
  });

  it('returns undefined when none of the candidate tags are used anywhere', () => {
    const resources = [buildResource({ tags: { owner: 'time-a' } })];
    const ledger = buildLedger([['r1', 100]]);

    const report = new UnitEconomicsService().build(resources, ledger);

    expect(report).toBeUndefined();
  });
});
