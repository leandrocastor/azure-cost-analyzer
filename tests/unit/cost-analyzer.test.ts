import { CostManagementClient } from '@azure/arm-costmanagement';

import { CostAnalyzerService } from '@/services/cost-analyzer';
import { AzureApiError } from '@/utils/errors';
import { QpuLimiter } from '@/utils/qpu-limiter';
import { mockCostEntries } from '../fixtures/mock-data';

const usageMock = vi.fn();
const nextLink = (token: string): string =>
  `https://management.azure.com/subscriptions/sub/providers/Microsoft.CostManagement/query?api-version=2025-03-01&$skiptoken=${encodeURIComponent(token)}`;

vi.mock('@azure/arm-costmanagement', () => ({
  CostManagementClient: vi.fn(function () {
    return {
      query: {
        usage: usageMock,
      },
    };
  }),
}));

describe('CostAnalyzerService', () => {
  const azureClient = {
    getCredential: vi.fn(() => ({ token: 'credential' })),
    getSubscriptionId: vi.fn(() => '11111111-1111-1111-1111-111111111111'),
    executeWithRetry: vi.fn(async <T>(operation: () => Promise<T>) => operation()),
  };

  // The production singleton enforces real Cost Management quotas; tests use an
  // unconstrained limiter so they do not sleep between assertions.
  const qpuLimiter = new QpuLimiter({ windows: [], sleep: async () => undefined });

  beforeEach(() => {
    usageMock.mockReset();
    azureClient.getCredential.mockClear();
    azureClient.getSubscriptionId.mockClear();
    azureClient.executeWithRetry.mockClear();
  });

  it('queries summarized costs', async () => {
    usageMock.mockResolvedValue({
      columns: [
        { name: 'PreTaxCost' },
        { name: 'UsageDate' },
        { name: 'Currency' },
        { name: 'ServiceName' },
        { name: 'ResourceGroup' },
        { name: 'ResourceLocation' },
      ],
      rows: [
        [100, '2026-01-01', 'USD', 'Compute', 'rg-a', 'eastus'],
        [50, '2026-01-02', 'USD', 'Storage', 'rg-b', 'westus'],
      ],
    });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    const summary = await service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service');
    expect(summary.totalAmount).toBe(150);
    expect(summary.byService).toEqual({ Compute: 100, Storage: 50 });
    expect(usageMock).toHaveBeenCalledWith(
      '/subscriptions/sub',
      expect.objectContaining({
        timePeriod: {
          from: new Date('2026-01-01'),
          to: new Date('2026-01-31'),
        },
      }),
    );
  });

  it('caches query results', async () => {
    usageMock.mockResolvedValue({
      columns: [{ name: 'PreTaxCost' }, { name: 'UsageDate' }, { name: 'Currency' }],
      rows: [[10, '2026-01-01', 'USD']],
    });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    await service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service');
    await service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service');
    expect(usageMock).toHaveBeenCalledTimes(1);
  });

  it.each(['summary', 'resources', 'history'])(
    'refuses unsafe continuation links in %s without caching partial coverage',
    async (kind) => {
      usageMock.mockResolvedValue({
        columns: [{ name: 'PreTaxCost' }, { name: 'Currency' }],
        rows: [[100, 'USD']],
        nextLink: 'https://example.invalid/next',
      });
      const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
      const query = (): Promise<unknown> =>
        kind === 'summary'
          ? service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service')
          : kind === 'resources'
            ? service.queryResourceCosts('sub', '2026-01-01', '2026-01-31')
            : service.getCostsByPeriod(1);
      await expect(query()).rejects.toThrow('continuation link');
      await expect(query()).rejects.toThrow('continuation link');
      expect(usageMock).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['summary', 'resources', 'history'])(
    'refuses mixed currencies in %s, including unallocated rows',
    async (kind) => {
      usageMock.mockResolvedValue({
        columns: [
          { name: 'PreTaxCost' },
          { name: 'UsageDate' },
          { name: 'Currency' },
          { name: 'ResourceId' },
        ],
        rows: [
          [100, '2026-01-01', 'USD', '/subscriptions/sub/vm'],
          [90, '2026-01-01', 'BRL', ''],
        ],
      });
      const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
      const result =
        kind === 'summary'
          ? service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service')
          : kind === 'resources'
            ? service.queryResourceCosts('sub', '2026-01-01', '2026-01-31')
            : service.getCostsByPeriod(1);
      await expect(result).rejects.toThrow('Mixed billing currencies');
    },
  );

  it('refuses anomaly aggregation across subscriptions with different currencies', () => {
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    expect(() =>
      service.detectAnomalies([
        { ...mockCostEntries[0]!, currency: 'USD' },
        { ...mockCostEntries[1]!, currency: 'BRL' },
      ]),
    ).toThrow('Mixed billing currencies');
  });

  it('includes zero-charge months in resource ledger coverage', async () => {
    usageMock.mockResolvedValue({
      columns: [
        { name: 'PreTaxCost' },
        { name: 'UsageDate' },
        { name: 'ResourceId' },
        { name: 'Currency' },
      ],
      rows: [[25, '2026-02-01', '/subscriptions/sub/disks/disk-a', 'BRL']],
    });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);

    const ledger = await service.queryResourceCosts('sub', '2026-01-01', '2026-03-31');

    expect(ledger.months).toEqual(['2026-02']);
    expect(ledger.coveredMonths).toEqual(['2026-01', '2026-02', '2026-03']);
    expect(ledger.resources['/subscriptions/sub/disks/disk-a']).toEqual({ '2026-02': 25 });
  });

  it('retains the observed currency when every billing row lacks a resource ID', async () => {
    usageMock.mockResolvedValue({
      columns: [{ name: 'PreTaxCost' }, { name: 'UsageDate' }, { name: 'ResourceId' }, { name: 'Currency' }],
      rows: [[25, '2026-02-01', '', 'BRL']],
    });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    const ledger = await service.queryResourceCosts('sub', '2026-01-01', '2026-03-31');
    expect(ledger.currency).toBe('BRL');
    expect(ledger.resources).toEqual({});
  });

  it('does not invent a currency for an empty resource-cost query', async () => {
    usageMock.mockResolvedValue({ columns: [], rows: [] });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    const ledger = await service.queryResourceCosts('sub', '2026-01-01', '2026-03-31');
    expect(ledger.currency).toBeNull();
    expect(ledger.resources).toEqual({});
    expect(await service.queryResourceCosts('sub', '2026-01-01', '2026-03-31')).toEqual(ledger);
    expect(usageMock).toHaveBeenCalledTimes(1);
  });

  it('marks only fully queried closed calendar months as complete', async () => {
    usageMock.mockResolvedValue({
      columns: [{ name: 'PreTaxCost' }, { name: 'UsageDate' }, { name: 'ResourceId' }, { name: 'Currency' }],
      rows: [[25, 20260228, '/subscriptions/sub/disks/disk-a', 'BRL']],
    });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    const ledger = await service.queryResourceCosts('sub', '2026-01-15', '2026-03-15');
    expect(ledger.coveredMonths).toEqual(['2026-01', '2026-02', '2026-03']);
    expect(ledger.completeMonths).toEqual(['2026-02']);
  });

  it('queries actual monthly costs grouped by the requested historical tag', async () => {
    usageMock.mockResolvedValue({
      columns: [
        { name: 'PreTaxCost' },
        { name: 'TagValue' },
        { name: 'UsageDate' },
        { name: 'Currency' },
      ],
      rows: [[123.45, 'checkout', 202609, 'BRL']],
    });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);

    const result = await service.queryCostsByTag('sub', '2026-08-01', '2026-10-16', 'app', [
      'checkout',
    ]);

    expect(result).toEqual([
      { period: '2026-09', tagValue: 'checkout', amount: 123.45, currency: 'BRL' },
    ]);
    expect(usageMock).toHaveBeenCalledWith(
      '/subscriptions/sub',
      expect.objectContaining({
        dataset: expect.objectContaining({
          granularity: 'Monthly',
          grouping: [{ type: 'TagKey', name: 'app' }],
          filter: { tags: { name: 'app', operator: 'In', values: ['checkout'] } },
        }),
      }),
    );
  });

  it('fails explicitly when tagged billing continuation links are unsafe', async () => {
    usageMock.mockResolvedValue({
      columns: [],
      rows: [],
      nextLink: 'https://example.invalid/next',
    });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    await expect(
      service.queryCostsByTag('sub', '2026-08-01', '2026-10-16', 'app', ['checkout']),
    ).rejects.toThrow('continuation link');
  });

  it.each(['summary', 'resources', 'history', 'tags'])(
    'collects all pages for %s queries',
    async (kind) => {
      const columns = [
        { name: 'PreTaxCost' },
        { name: 'UsageDate' },
        { name: 'Currency' },
        { name: kind === 'tags' ? 'TagValue' : 'ResourceId' },
      ];
      const pageRow = (amount: number): unknown[] => [
        amount,
        '2026-01-01',
        'USD',
        kind === 'tags' ? 'checkout' : '/subscriptions/sub/vm',
      ];
      usageMock
        .mockResolvedValueOnce({ columns, rows: [pageRow(100)], nextLink: nextLink('page+2/=') })
        .mockResolvedValueOnce({ columns, rows: [pageRow(-10)], nextLink: nextLink('page3') })
        .mockResolvedValueOnce({ columns, rows: [pageRow(25)] });
      const limiter = new QpuLimiter({ windows: [], sleep: async () => undefined });
      const acquire = vi.spyOn(limiter, 'acquire');
      azureClient.getSubscriptionId.mockReturnValueOnce('sub');
      const service = new CostAnalyzerService(azureClient as never, limiter);
      if (kind === 'summary') {
        expect(
          (await service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service')).totalAmount,
        ).toBe(115);
        await service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service');
      } else if (kind === 'resources') {
        expect(
          (await service.queryResourceCosts('sub', '2026-01-01', '2026-01-31')).resources[
            '/subscriptions/sub/vm'
          ],
        ).toEqual({ '2026-01': 115 });
        await service.queryResourceCosts('sub', '2026-01-01', '2026-01-31');
      } else if (kind === 'history') {
        expect((await service.getCostsByPeriod(1)).map((row) => row.amount)).toEqual([
          100, -10, 25,
        ]);
      } else {
        expect(
          (
            await service.queryCostsByTag('sub', '2026-01-01', '2026-01-31', 'app', ['checkout'])
          ).map((row) => row.amount),
        ).toEqual([100, -10, 25]);
        await service.queryCostsByTag('sub', '2026-01-01', '2026-01-31', 'app', ['checkout']);
      }
      expect(usageMock).toHaveBeenCalledTimes(3);
      expect(acquire).toHaveBeenCalledTimes(3);
      expect(usageMock.mock.calls[1]).toEqual(usageMock.mock.calls[0]);
      expect(usageMock.mock.calls[2]).toEqual(usageMock.mock.calls[0]);
    },
  );

  it('detects repeated continuation tokens instead of looping or double counting', async () => {
    usageMock.mockResolvedValue({
      columns: [{ name: 'PreTaxCost' }],
      rows: [[10]],
      nextLink: nextLink('repeat'),
    });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    await expect(service.queryResourceCosts('sub', '2026-01-01', '2026-01-31')).rejects.toThrow(
      'repeated a continuation token',
    );
    expect(usageMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    'https://other.invalid/subscriptions/sub/providers/Microsoft.CostManagement/query?$skiptoken=x',
    'http://management.azure.com/subscriptions/sub/providers/Microsoft.CostManagement/query?$skiptoken=x',
    'https://management.azure.com/subscriptions/other/providers/Microsoft.CostManagement/query?$skiptoken=x',
    'https://management.azure.com/subscriptions/sub/providers/Microsoft.CostManagement/query',
    'https://user:password@management.azure.com/subscriptions/sub/providers/Microsoft.CostManagement/query?$skiptoken=x',
    'https://management.azure.com/subscriptions/sub/providers/Microsoft.CostManagement/query?$skiptoken=x#fragment',
    'https://[',
  ])('does not request untrusted or unusable nextLink %s', async (link) => {
    usageMock.mockResolvedValue({ columns: [], rows: [], nextLink: link });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    await expect(service.queryResourceCosts('sub', '2026-01-01', '2026-01-31')).rejects.toThrow(
      'continuation link',
    );
    expect(usageMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    undefined,
    { columns: [{ name: 'Currency' }, { name: 'PreTaxCost' }], rows: [['USD', 2]] },
    { columns: [{ name: 'PreTaxCost' }, { name: 'Currency' }], rows: [[2]] },
    { columns: [{ name: 'PreTaxCost' }, { name: 'Currency' }] },
    { rows: [] },
    { columns: [{ name: 'PreTaxCost' }, { name: 'Currency' }], rows: ['invalid'] },
  ])(
    'discards all results if a later page is absent or has an inconsistent schema',
    async (secondPage) => {
      usageMock
        .mockResolvedValueOnce({
          columns: [{ name: 'PreTaxCost' }, { name: 'Currency' }],
          rows: [[10, 'USD']],
          nextLink: nextLink('next'),
        })
        .mockResolvedValueOnce(secondPage);
      const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
      await expect(service.queryResourceCosts('sub', '2026-01-01', '2026-01-31')).rejects.toThrow(
        'partial results were discarded',
      );
    },
  );

  it.each(['summary', 'resources', 'history', 'tags'])(
    'rejects incomplete first pages for %s without caching them',
    async (kind) => {
      usageMock.mockResolvedValue({ columns: [] });
      const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
      const query = (): Promise<unknown> =>
        kind === 'summary'
          ? service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service')
          : kind === 'resources'
            ? service.queryResourceCosts('sub', '2026-01-01', '2026-01-31')
            : kind === 'history'
              ? service.getCostsByPeriod(1)
              : service.queryCostsByTag('sub', '2026-01-01', '2026-01-31', 'app', ['a']);
      await expect(query()).rejects.toThrow('incomplete page');
      await expect(query()).rejects.toThrow('incomplete page');
      expect(usageMock).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    undefined,
    {},
    { rows: [] },
    { columns: [] },
    { columns: [], rows: null },
    { columns: [{ name: 'PreTaxCost' }, { name: 'PreTaxCost' }], rows: [[1, 2]] },
    { columns: [{ name: '' }], rows: [[1]] },
  ])('rejects malformed initial pages instead of inventing an empty result', async (page) => {
    usageMock.mockResolvedValue(page);
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    await expect(service.queryResourceCosts('sub', '2026-01-01', '2026-01-31')).rejects.toThrow(
      'partial results were discarded',
    );
  });

  it.each(['', '   ', 42])('rejects an invalid continuation value %s', async (link) => {
    usageMock.mockResolvedValue({ columns: [], rows: [], nextLink: link });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    await expect(service.queryResourceCosts('sub', '2026-01-01', '2026-01-31')).rejects.toThrow(
      'invalid continuation link',
    );
    expect(usageMock).toHaveBeenCalledTimes(1);
  });

  it('does not cache a first page when a later request fails', async () => {
    const first = { columns: [{ name: 'PreTaxCost' }, { name: 'Currency' }], rows: [[10, 'USD']], nextLink: nextLink('next') };
    usageMock
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce(new Error('Second page unavailable'))
      .mockResolvedValueOnce({ columns: [{ name: 'PreTaxCost' }, { name: 'Currency' }], rows: [[20, 'USD']] });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    await expect(service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service')).rejects.toThrow(
      'Second page unavailable',
    );
    expect(
      (await service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service')).totalAmount,
    ).toBe(20);
    expect(usageMock).toHaveBeenCalledTimes(3);
  });

  it('accepts a relative continuation link and an empty final page with the same columns', async () => {
    const columns = [{ name: 'PreTaxCost' }, { name: 'Currency' }];
    usageMock
      .mockResolvedValueOnce({
        columns,
        rows: [[12, 'USD']],
        nextLink:
          '/subscriptions/sub/providers/Microsoft.CostManagement/query?api-version=2025-03-01&$skiptoken=relative',
      })
      .mockResolvedValueOnce({ columns, rows: [] });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    expect(
      (await service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service')).totalAmount,
    ).toBe(12);
    expect(usageMock).toHaveBeenCalledTimes(2);
  });

  it('still rejects mixed currencies when each page has only a single currency', async () => {
    const columns = [{ name: 'PreTaxCost' }, { name: 'Currency' }];
    usageMock
      .mockResolvedValueOnce({
        columns,
        rows: [[10, 'USD']],
        nextLink: nextLink('other-currency'),
      })
      .mockResolvedValueOnce({ columns, rows: [[12, 'BRL']] });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    await expect(service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service')).rejects.toThrow(
      'Mixed billing currencies',
    );
  });

  it('retrieves costs by period', async () => {
    usageMock.mockResolvedValue({
      columns: [
        { name: 'PreTaxCost' },
        { name: 'UsageDate' },
        { name: 'Currency' },
        { name: 'ServiceName' },
        { name: 'ResourceGroup' },
        { name: 'ResourceLocation' },
      ],
      rows: [[75, '2026-01-01', 'USD', 'Compute', 'rg-a', 'eastus']],
    });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    const entries = await service.getCostsByPeriod(2);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.service).toBe('Compute');
  });

  it('analyzes month over month trends', async () => {
    usageMock.mockResolvedValue({
      columns: [
        { name: 'PreTaxCost' },
        { name: 'UsageDate' },
        { name: 'Currency' },
        { name: 'ServiceName' },
        { name: 'ResourceGroup' },
        { name: 'ResourceLocation' },
      ],
      rows: [
        [100, '2026-01-01', 'USD', 'Compute', 'rg-a', 'eastus'],
        [200, '2026-02-01', 'USD', 'Compute', 'rg-a', 'eastus'],
      ],
    });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    const trends = await service.analyzeTrends(2);
    expect(trends).toHaveLength(2);
    expect(trends[1]?.percentChange).toBe(100);
  });

  it('detects a large increase over a flat five-month baseline', () => {
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    const anomalies = service.detectAnomalies([
      ...['01', '02', '03', '04', '05'].map((month) => ({
        ...mockCostEntries[0], date: `2026-${month}`, amount: 100,
      })),
      { ...mockCostEntries[4], date: '2026-06', amount: 1000 },
    ]);
    expect(anomalies).toHaveLength(1);
    expect(anomalies[0]?.date).toBe('2026-06');
    expect(anomalies[0]?.deviation).toBeNull();
    expect(anomalies[0]?.severity).toBe('high');
  });

  it('does not score a spike when the preceding months have gaps', () => {
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    const entries = ['01', '02', '04', '05', '06'].map((month, index) => ({
      ...mockCostEntries[0], date: `2026-${month}`, amount: index === 4 ? 1000 : 100,
    }));
    expect(service.detectAnomalies(entries)).toEqual([]);
  });

  it('returns no anomalies for flat datasets', () => {
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    const anomalies = service.detectAnomalies([
      { ...mockCostEntries[0], amount: 100 },
      { ...mockCostEntries[1], amount: 100 },
    ]);
    expect(anomalies).toEqual([]);
  });

  it('aggregates same-month rows into a single total before scoring', () => {
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    // Two rows share the same month (service/resourceGroup breakdown); the
    // anomaly must be evaluated against the summed month, not each row.
    const anomalies = service.detectAnomalies([
      { ...mockCostEntries[0], date: '2026-01', amount: 50 },
      { ...mockCostEntries[1], date: '2026-01', amount: 50 },
      { ...mockCostEntries[2], date: '2026-02', amount: 105 },
      { ...mockCostEntries[3], date: '2026-03', amount: 95 },
      { ...mockCostEntries[0], date: '2026-04', amount: 100 },
      { ...mockCostEntries[1], date: '2026-05', amount: 98 },
      { ...mockCostEntries[2], date: '2026-06', amount: 102 },
      { ...mockCostEntries[3], date: '2026-07', amount: 97 },
      { ...mockCostEntries[0], date: '2026-08', amount: 103 },
      { ...mockCostEntries[1], date: '2026-09', amount: 101 },
      { ...mockCostEntries[4], date: '2026-10', amount: 300 },
    ]);
    expect(anomalies).toHaveLength(1);
    expect(anomalies[0]?.date).toBe('2026-10');
    expect(anomalies[0]?.amount).toBe(300);
  });

  it('attributes the anomaly to the service and resource group that drove it', () => {
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    const baseline = {
      currency: 'USD',
      service: 'Compute',
      resourceGroup: 'rg-a',
      location: 'eastus',
      tags: {},
    };
    const anomalies = service.detectAnomalies([
      { ...baseline, date: '2026-01', amount: 100 },
      { ...baseline, date: '2026-02', amount: 110 },
      { ...baseline, date: '2026-03', amount: 95 },
      { ...baseline, date: '2026-04', amount: 105 },
      { ...baseline, date: '2026-05', amount: 98 },
      { ...baseline, date: '2026-06', amount: 102 },
      { ...baseline, date: '2026-07', amount: 97 },
      { ...baseline, date: '2026-08', amount: 103 },
      { ...baseline, date: '2026-09', amount: 101 },
      // Spike concentrated entirely in "Storage"/"rg-b": the report must point there.
      {
        date: '2026-10',
        amount: 300,
        currency: 'USD',
        service: 'Storage',
        resourceGroup: 'rg-b',
        location: 'westus',
        tags: {},
      },
    ]);

    expect(anomalies).toHaveLength(1);
    const serviceRootCause = anomalies[0]?.rootCauses.find((item) => item.dimension === 'service');
    expect(serviceRootCause?.key).toBe('Storage');
    const rgRootCause = anomalies[0]?.rootCauses.find((item) => item.dimension === 'resourceGroup');
    expect(rgRootCause?.key).toBe('rg-b');
  });

  it('forecasts future costs', async () => {
    usageMock.mockResolvedValue({
      columns: [
        { name: 'PreTaxCost' },
        { name: 'UsageDate' },
        { name: 'Currency' },
        { name: 'ServiceName' },
        { name: 'ResourceGroup' },
        { name: 'ResourceLocation' },
      ],
      rows: [
        [100, '2026-01-01', 'USD', 'Compute', 'rg-a', 'eastus'],
        [120, '2026-02-01', 'USD', 'Compute', 'rg-a', 'eastus'],
        [144, '2026-03-01', 'USD', 'Compute', 'rg-a', 'eastus'],
      ],
    });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    const forecasts = await service.forecastCosts(3);
    expect(forecasts).toHaveLength(3);
    expect(forecasts[0]?.trend).toBe('up');
    expect(forecasts[0]?.confidence).toBeNull();
  });

  it('excludes the open month and requires three consecutive closed months for forecasting', async () => {
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    const now = new Date();
    const month = (offset: number): string =>
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1)).toISOString().slice(0, 7);
    vi.spyOn(service, 'analyzeTrends').mockResolvedValue([
      { period: month(-3), amount: 100, percentChange: 0 },
      { period: month(-2), amount: 100, percentChange: 0 },
      { period: month(-1), amount: 100, percentChange: 0 },
      { period: month(0), amount: 10, percentChange: -90 },
    ]);
    const forecast = await service.forecastCosts(3);
    expect(forecast[0]?.period).toBe(month(0));
    expect(forecast[0]?.forecastAmount).toBe(100);
    expect(forecast[0]?.confidence).toBeNull();
  });

  it('returns empty forecast when there are no trends', async () => {
    usageMock.mockResolvedValue({ columns: [], rows: [] });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    await expect(service.forecastCosts(3)).resolves.toEqual([]);
  });

  it('wraps SDK failures with AzureApiError in queryCosts', async () => {
    usageMock.mockRejectedValue(new Error('boom'));
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    await expect(
      service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service'),
    ).rejects.toBeInstanceOf(AzureApiError);
  });

  it('wraps SDK failures with AzureApiError in getCostsByPeriod', async () => {
    usageMock.mockRejectedValue(new Error('boom'));
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    await expect(service.getCostsByPeriod(1)).rejects.toBeInstanceOf(AzureApiError);
  });

  it.each([
    ['service', 'ServiceName'],
    ['resource-group', 'ResourceGroup'],
    ['location', 'ResourceLocation'],
    ['tags', 'TagKey'],
  ])('maps group-by %s into Azure dimensions', async (groupBy, dimension) => {
    usageMock.mockResolvedValue({
      columns: [{ name: 'PreTaxCost' }, { name: 'Currency' }],
      rows: [[0, 'USD']],
    });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    await service.queryCosts('sub', '2026-01-01', '2026-01-31', groupBy as 'service');
    const grouping = (usageMock.mock.calls[0]?.[1] as { dataset: { grouping: { name: string }[] } })
      .dataset.grouping;
    expect(grouping[0]).toEqual({ type: 'Dimension', name: dimension });
    expect(grouping.length).toBeLessThanOrEqual(2);
  });

  it('omits dimensions that were not part of the query instead of inventing buckets', async () => {
    usageMock.mockResolvedValue({
      columns: [
        { name: 'PreTaxCost' },
        { name: 'ServiceName' },
        { name: 'ResourceGroup' },
        { name: 'Currency' },
      ],
      rows: [[100, 'Compute', 'rg-a', 'BRL']],
    });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);

    const summary = await service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service');

    expect(summary.byService).toEqual({ Compute: 100 });
    expect(summary.byResourceGroup).toEqual({ 'rg-a': 100 });
    expect(summary.byLocation).toEqual({});
  });

  it('reports throttling with actionable guidance', async () => {
    usageMock.mockRejectedValue(new Error('Too many requests. Please retry.'));
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);

    await expect(service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service')).rejects.toThrow(
      /Cost Management/,
    );
  });

  it('explains missing permissions instead of a generic failure', async () => {
    usageMock.mockRejectedValue(Object.assign(new Error('denied'), { statusCode: 403 }));
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);

    await expect(service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service')).rejects.toThrow(
      /Cost Management Reader/,
    );
  });

  it('requests at most two groupings so the API accepts the query', async () => {
    usageMock.mockResolvedValue({ columns: [], rows: [] });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);

    await service.getCostsByPeriod(3);

    const dataset = (usageMock.mock.calls[0]?.[1] as { dataset: { grouping: unknown[] } }).dataset;
    expect(dataset.grouping).toHaveLength(2);
  });

  it('keeps charges that Azure returns without a resource group', async () => {
    usageMock.mockResolvedValue({
      columns: [
        { name: 'PreTaxCost' },
        { name: 'ServiceName' },
        { name: 'ResourceGroup' },
        { name: 'Currency' },
      ],
      rows: [
        [100, 'Compute', 'rg-a', 'BRL'],
        [25, 'Support', '', 'BRL'],
      ],
    });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);

    const summary = await service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service');

    expect(summary.totalAmount).toBe(125);
    expect(summary.byResourceGroup['rg-a']).toBe(100);
    expect(Object.values(summary.byResourceGroup)).toContain(25);
  });

  it('keeps credits reported as negative charges', async () => {
    usageMock.mockResolvedValue({
      columns: [
        { name: 'PreTaxCost' },
        { name: 'ServiceName' },
        { name: 'ResourceGroup' },
        { name: 'Currency' },
      ],
      rows: [
        [100, 'Compute', 'rg-a', 'BRL'],
        [-30, 'Refund', 'rg-a', 'BRL'],
      ],
    });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);

    const summary = await service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service');

    expect(summary.totalAmount).toBe(70);
    expect(summary.byService.Refund).toBe(-30);
  });

  it.each([NaN, null, '', 'not-a-number'])('rejects invalid financial amount %s', async (invalid) => {
    usageMock.mockResolvedValue({
      columns: [{ name: 'PreTaxCost' }, { name: 'ServiceName' }, { name: 'Currency' }],
      rows: [
        [100, 'Compute', 'BRL'],
        [invalid, 'Broken', 'BRL'],
      ],
    });

    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);

    await expect(service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service'))
      .rejects.toThrow('missing or invalid amount');
  });

  it('does not silently label costs with an unknown currency as USD', async () => {
    usageMock.mockResolvedValue({
      columns: [{ name: 'PreTaxCost' }, { name: 'Currency' }],
      rows: [[100, null]],
    });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    await expect(service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service'))
      .rejects.toThrow('missing or invalid currency');
  });

  it('does not invent a USD summary when the response has no rows', async () => {
    usageMock.mockResolvedValue({ columns: [], rows: [] });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    await expect(service.queryCosts('sub', '2026-01-01', '2026-01-31', 'service'))
      .rejects.toThrow('billing currency and total cannot be confirmed');
  });

  it('normalizes numeric Azure dates before calculating trends', async () => {
    usageMock.mockResolvedValue({
      columns: [{ name: 'PreTaxCost' }, { name: 'UsageDate' }, { name: 'Currency' }],
      rows: [[100, 20260831, 'BRL'], [120, 20260930, 'BRL']],
    });
    const service = new CostAnalyzerService(azureClient as never, qpuLimiter);
    expect((await service.analyzeTrends(2)).map((item) => item.period)).toEqual(['2026-08', '2026-09']);
  });

  it('constructs the Azure client', () => {
    new CostAnalyzerService(azureClient as never, qpuLimiter);
    expect(CostManagementClient).toBeDefined();
  });
});
