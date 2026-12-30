import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { generateStaticReport } from '@/dashboard/report';
import { CostDiffService, type ReportSnapshot } from '@/services/cost-diff';
import { ValidationError } from '@/utils/errors';
import { mockCostSummary, mockIdleResources } from '../fixtures/mock-data';

const snapshot = (overrides: Partial<ReportSnapshot> = {}): ReportSnapshot => ({
  generatedAt: '2026-01-01T00:00:00.000Z',
  subscriptionId: 'sub-id',
  costs: mockCostSummary,
  idleResources: mockIdleResources,
  comparisonScope: {
    subscriptionIds: ['sub-id'], costQueriesComplete: true, detectorCoverageComplete: true,
  },
  ...overrides,
});

describe('CostDiffService', () => {
  const service = new CostDiffService();

  it('computes the total delta and percentage change', () => {
    const diff = service.compare(
      snapshot(),
      snapshot({ costs: { ...mockCostSummary, totalAmount: 1326 } }),
    );

    expect(diff.totalPrevious).toBe(1105);
    expect(diff.totalCurrent).toBe(1326);
    expect(diff.totalDelta).toBe(221);
    expect(diff.totalPercentChange).toBe(20);
  });

  it('returns a null percentage change when there is no baseline value', () => {
    const diff = service.compare(
      snapshot({ costs: { ...mockCostSummary, totalAmount: 0 } }),
      snapshot({ costs: { ...mockCostSummary, totalAmount: 500 } }),
    );

    expect(diff.totalPercentChange).toBeNull();
  });

  it('does not present misleading percentages across negative costs', () => {
    const diff = service.compare(
      snapshot({ costs: { ...mockCostSummary, totalAmount: -100, byService: { Compute: -10 } } }),
      snapshot({ costs: { ...mockCostSummary, totalAmount: -50, byService: { Compute: 5 } } }),
    );
    expect(diff.totalDelta).toBe(50);
    expect(diff.totalPercentChange).toBeNull();
    expect(diff.byService.find((item) => item.key === 'Compute')?.percentChange).toBeNull();
  });

  it('requires matching currencies and complete evidence for the same selected subscriptions', () => {
    const full = { subscriptionIds: ['sub-a', 'sub-b'], costQueriesComplete: true, detectorCoverageComplete: true };
    const before = snapshot({ comparisonScope: full, subscriptionId: '2 subscriptions: same label' });
    expect(() => service.compare(before, snapshot({
      comparisonScope: { ...full, subscriptionIds: ['SUB-B', 'SUB-A'] },
    }))).not.toThrow();
    expect(() => service.compare(before, snapshot({
      subscriptionId: before.subscriptionId,
      comparisonScope: { ...full, subscriptionIds: ['sub-a', 'sub-c'] },
    }))).toThrow('assinaturas selecionadas diferem');
    expect(() => service.compare(before, snapshot({
      comparisonScope: { ...full, costQueriesComplete: false },
    }))).toThrow('consultas de custo e detecção completas');
    expect(() => service.compare(before, snapshot({
      comparisonScope: { ...full, detectorCoverageComplete: false },
    }))).toThrow('consultas de custo e detecção completas');
    expect(() => service.compare(before, snapshot({
      comparisonScope: { ...full, subscriptionIds: ['sub-a', 'SUB-A', 'sub-b'] },
    }))).toThrow('assinaturas duplicadas');
    expect(() => service.compare(before, snapshot({
      comparisonScope: full, costs: { ...mockCostSummary, currency: 'BRL' },
    }))).toThrow('moedas diferentes');
    const legacy = snapshot();
    delete legacy.comparisonScope;
    expect(() => service.compare(legacy, snapshot())).toThrow('sem metadados');
  });

  it('ranks bucket deltas by absolute movement and drops unchanged entries', () => {
    const diff = service.compare(
      snapshot(),
      snapshot({
        costs: {
          ...mockCostSummary,
          byService: { Compute: 205, Storage: 400, Database: 800 },
        },
      }),
    );

    expect(diff.byService.map((entry) => entry.key)).toEqual(['Storage', 'Database']);
    expect(diff.byService[0]?.delta).toBe(270);
    expect(diff.byService[1]?.delta).toBe(30);
  });

  it('identifies new and resolved idle resources by resource id', () => {
    const diff = service.compare(
      snapshot({ idleResources: [mockIdleResources[0]!] }),
      snapshot({ idleResources: [mockIdleResources[1]!] }),
    );

    expect(diff.newIdleResources).toEqual(['storea']);
    expect(diff.resolvedIdleResources).toEqual(['vm-a']);
  });

  it('matches resource IDs case-insensitively between snapshots', () => {
    const item = mockIdleResources[0]!;
    const diff = service.compare(
      snapshot({ idleResources: [item] }),
      snapshot({ idleResources: [{ ...item, resource: { ...item.resource, id: item.resource.id.toUpperCase() } }] }),
    );
    expect(diff.newIdleResources).toEqual([]);
    expect(diff.resolvedIdleResources).toEqual([]);
  });

  it('loads a snapshot back from a generated HTML report', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'aca-diff-'));
    const file = path.join(directory, 'report.html');
    await writeFile(
      file,
      generateStaticReport({
        generatedAt: '2026-01-01T00:00:00.000Z',
        subscriptionId: 'sub-id',
        comparisonScope: snapshot().comparisonScope!,
        costs: mockCostSummary,
        idleResources: mockIdleResources,
        recommendations: [],
      }),
      'utf8',
    );

    const loaded = await service.loadSnapshot(file);

    expect(loaded.costs.totalAmount).toBe(1105);
    expect(loaded.idleResources).toHaveLength(mockIdleResources.length);
    expect(loaded.generatedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(loaded.comparisonScope).toEqual(snapshot().comparisonScope);
  });

  it('loads a snapshot from a raw JSON file', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'aca-diff-'));
    const file = path.join(directory, 'snapshot.json');
    await writeFile(file, JSON.stringify(snapshot()), 'utf8');

    const loaded = await service.loadSnapshot(file);

    expect(loaded.costs.totalAmount).toBe(1105);
  });

  it('rejects a missing file with a clear message', async () => {
    await expect(service.loadSnapshot('/tmp/does-not-exist-42.html')).rejects.toThrow(ValidationError);
  });

  it('rejects a file that is not a valid report', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'aca-diff-'));
    const file = path.join(directory, 'garbage.html');
    await writeFile(file, '<html><body>não é um relatório</body></html>', 'utf8');

    await expect(service.loadSnapshot(file)).rejects.toThrow(ValidationError);
  });

  it('rejects a report without comparable cost data', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'aca-diff-'));
    const file = path.join(directory, 'partial.json');
    await writeFile(file, JSON.stringify({ generatedAt: 'x' }), 'utf8');

    await expect(service.loadSnapshot(file)).rejects.toThrow(/dados de custo compar/i);
  });

  it('rejects incomplete or malformed snapshot data rather than inventing empty findings', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'aca-comparison-'));
    const file = path.join(directory, 'snapshot.json');
    try {
      await writeFile(file, JSON.stringify({ ...snapshot(), idleResources: undefined }));
      await expect(service.loadSnapshot(file)).rejects.toThrow(/dados de custo compar/i);
      await writeFile(file, JSON.stringify({ ...snapshot(), idleResources: [{}] }));
      await expect(service.loadSnapshot(file)).rejects.toThrow(/achados inválidos/i);
    } finally {
      await unlink(file);
      await rmdir(directory);
    }
  });
});
