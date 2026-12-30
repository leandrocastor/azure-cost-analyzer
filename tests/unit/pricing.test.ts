import { PricingService, toMonthlyAmount, HOURS_PER_MONTH } from '@/services/pricing';

const jsonResponse = (payload: unknown): Response => ({
  ok: true,
  json: async () => {
    if (!payload || typeof payload !== 'object' || !('Items' in payload) || !Array.isArray(payload.Items)) return payload;
    return {
      ...payload,
      Items: payload.Items.map((item: unknown, index: number) =>
        item && typeof item === 'object'
          ? {
            meterId: `meter-${index}`, productId: 'product', skuId: 'sku',
            effectiveStartDate: '2020-01-01T00:00:00Z', tierMinimumUnits: 0,
            ...item,
          }
          : item),
    };
  },
}) as unknown as Response;

describe('toMonthlyAmount', () => {
  it('projects hourly meters over a billing month', () => {
    expect(toMonthlyAmount(1, '1 Hour')).toBe(HOURS_PER_MONTH);
  });

  it('divides meters quoted in blocks of hours', () => {
    expect(toMonthlyAmount(100, '100 Hours')).toBe(HOURS_PER_MONTH);
  });

  it('passes monthly meters through', () => {
    expect(toMonthlyAmount(50, '1/Month')).toBe(50);
  });

  it('projects daily meters over thirty days', () => {
    expect(toMonthlyAmount(2, '1 Day')).toBe(60);
  });

  it('rejects units that cannot be projected without usage data', () => {
    expect(toMonthlyAmount(0.05, '1 GB')).toBeUndefined();
    expect(toMonthlyAmount(0.01, '10K')).toBeUndefined();
    expect(toMonthlyAmount(0.05, '1 GB/Month')).toBeUndefined();
    expect(toMonthlyAmount(0.05, '1 GB/Hour')).toBeUndefined();
    expect(toMonthlyAmount(1, '0 Hour')).toBeUndefined();
    expect(toMonthlyAmount(Infinity, '1 Hour')).toBeUndefined();
  });
});

describe('PricingService', () => {
  it('returns the monthly list price for a SKU', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        Items: [
          {
            retailPrice: 0.159,
            unitPrice: 0.159,
            currencyCode: 'USD',
            unitOfMeasure: '1 Hour',
            meterName: 'D2s v3',
            armSkuName: 'Standard_D2s_v3',
            armRegionName: 'brazilsouth',
          },
        ],
      }),
    );

    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const price = await service.getMonthlyPrice({
      serviceName: 'Virtual Machines',
      region: 'brazilsouth',
      armSkuName: 'Standard_D2s_v3',
    });

    expect(price?.amount).toBe(116.07);
    expect(price?.meterName).toBe('D2s v3');
  });

  it('ignores spot and low priority meters that would understate the savings', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        Items: [
          { retailPrice: 0.005, currencyCode: 'USD', unitOfMeasure: '1 Hour', meterName: 'D2s v3 Spot', armRegionName: 'eastus' },
          { retailPrice: 0.008, currencyCode: 'USD', unitOfMeasure: '1 Hour', meterName: 'D2s v3 Low Priority', armRegionName: 'eastus' },
          { retailPrice: 0.1, currencyCode: 'USD', unitOfMeasure: '1 Hour', meterName: 'D2s v3', armRegionName: 'eastus' },
        ],
      }),
    );

    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const price = await service.getMonthlyPrice({ serviceName: 'Virtual Machines', region: 'eastus' });

    expect(price?.meterName).toBe('D2s v3');
  });

  it('picks the cheapest eligible meter to keep estimates conservative', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        Items: [
          { retailPrice: 0.2, currencyCode: 'USD', unitOfMeasure: '1 Hour', meterName: 'D2s v3 Windows', armRegionName: 'eastus' },
          { retailPrice: 0.1, currencyCode: 'USD', unitOfMeasure: '1 Hour', meterName: 'D2s v3', armRegionName: 'eastus' },
        ],
      }),
    );

    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const price = await service.getMonthlyPrice({ serviceName: 'Virtual Machines', region: 'eastus' });

    expect(price?.amount).toBe(73);
  });

  it('narrows results with a meter name pattern', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        Items: [
          { retailPrice: 0.001, currencyCode: 'USD', unitOfMeasure: '1 Hour', meterName: 'Data Transfer', armRegionName: 'eastus' },
          { retailPrice: 0.005, currencyCode: 'USD', unitOfMeasure: '1 Hour', meterName: 'Standard Static IP Addresses', armRegionName: 'eastus' },
        ],
      }),
    );

    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const price = await service.getMonthlyPrice({
      serviceName: 'Virtual Network',
      region: 'eastus',
      meterNamePattern: /ip address/i,
    });

    expect(price?.meterName).toBe('Standard Static IP Addresses');
  });

  it('narrows results with a product name pattern, distinguishing Windows from Linux meters', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        Items: [
          { retailPrice: 0.001, currencyCode: 'USD', unitOfMeasure: '1 Hour', meterName: 'S1 App', productName: '', armRegionName: 'brazilsouth' },
          { retailPrice: 0.122, currencyCode: 'USD', unitOfMeasure: '1 Hour', meterName: 'S1 App', productName: 'Azure App Service Standard Plan - Linux', armRegionName: 'brazilsouth' },
          { retailPrice: 0.09, currencyCode: 'USD', unitOfMeasure: '1 Hour', meterName: 'S1 App', productName: 'Azure App Service Standard Plan', armRegionName: 'brazilsouth' },
        ],
      }),
    );

    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const price = await service.getMonthlyPrice({
      serviceName: 'Azure App Service',
      region: 'brazilsouth',
      meterNamePattern: /^S\s*1(\s*App)?$/i,
      productNamePattern: /^(?!.*linux).*$/i,
    });

    expect(price?.amount).toBe(65.7);
  });

  it('requests the currency Azure bills the tenant in', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ Items: [] }));
    const service = new PricingService({ currency: 'BRL', fetchImpl: fetchImpl as unknown as typeof fetch });

    await service.getMonthlyPrice({ serviceName: 'Virtual Machines', region: 'brazilsouth' });

    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain('currencyCode=BRL');
  });

  it('escapes single quotes so a SKU name cannot break the filter', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ Items: [] }));
    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });

    await service.getMonthlyPrice({ serviceName: "O'Brien", region: 'eastus' });

    expect(decodeURIComponent(String(fetchImpl.mock.calls[0]?.[0]))).toContain("O''Brien");
  });

  it('rejects meters whose exact SKU or meter name differs from the query', async () => {
    const base = { retailPrice: 1, currencyCode: 'USD', unitOfMeasure: '1/Month', meterName: 'Disk', armRegionName: 'eastus', armSkuName: 'SKU-A' };
    const fetchImpl = vi.fn(async () => jsonResponse({ Items: [
      { ...base, armSkuName: 'SKU-B' }, { ...base, armSkuName: undefined },
      { ...base, meterName: 'Other' },
    ] }));
    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await service.getMonthlyPrice({ serviceName: 'Storage', region: 'eastus', armSkuName: 'SKU-A', meterName: 'Disk' })).toBeUndefined();
  });

  it('caches lookups so a report does not repeat the same query', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        Items: [{ retailPrice: 0.1, currencyCode: 'USD', unitOfMeasure: '1 Hour', meterName: 'D2s v3', armRegionName: 'eastus', armSkuName: 'Standard_D2s_v3' }],
      }),
    );

    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const query = { serviceName: 'Virtual Machines', region: 'eastus', armSkuName: 'Standard_D2s_v3' };

    await service.getMonthlyPrice(query);
    await service.getMonthlyPrice(query);

    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('caches a miss so an unpriceable SKU is not queried repeatedly', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ Items: [] }));
    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const query = { serviceName: 'Virtual Machines', region: 'eastus' };

    expect(await service.getMonthlyPrice(query)).toBeUndefined();
    expect(await service.getMonthlyPrice(query)).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('returns undefined instead of throwing when the API fails', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 503 }) as unknown as Response);
    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });

    expect(await service.getMonthlyPrice({ serviceName: 'Virtual Machines', region: 'eastus' })).toBeUndefined();
    expect(service.isUnavailable).toBe(true);
  });

  it('stops calling the API after an outage so the report is not delayed', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('network down');
    });
    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });

    await service.getMonthlyPrice({ serviceName: 'Virtual Machines', region: 'eastus' });
    await service.getMonthlyPrice({ serviceName: 'Storage', region: 'westus' });

    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('ignores meters priced in units that cannot be projected monthly', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        Items: [{ retailPrice: 0.05, currencyCode: 'USD', unitOfMeasure: '1 GB', meterName: 'Hot LRS Data Stored', armRegionName: 'eastus' }],
      }),
    );

    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });

    expect(await service.getMonthlyPrice({ serviceName: 'Storage', region: 'eastus' })).toBeUndefined();
  });
  it('narrows the query server side when an exact meter is known', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        Items: [{ retailPrice: 23.96, currencyCode: 'BRL', unitOfMeasure: '1/Month', meterName: 'P10 LRS Disk', armRegionName: 'brazilsouth' }],
      }),
    );

    const service = new PricingService({ currency: 'BRL', fetchImpl: fetchImpl as unknown as typeof fetch });
    const price = await service.getMonthlyPrice({ serviceName: 'Storage', region: 'brazilsouth', meterName: 'P10 LRS Disk' });

    expect(price?.amount).toBe(23.96);
    // Storage exposes hundreds of meters per region, so relying on a client-side
    // filter would only ever inspect the first page of results.
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain('meterName+eq+%27P10+LRS+Disk%27');
  });

  it('follows pagination so a meter beyond the first page is still found', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          Items: [{ meterId: 'data', retailPrice: 99, currencyCode: 'USD', unitOfMeasure: '1 GB', meterName: 'Data Stored', armRegionName: 'eastus' }],
          NextPageLink: 'https://prices.azure.com/api/retail/prices?page=2',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          Items: [{ meterId: 'disk', retailPrice: 10, currencyCode: 'USD', unitOfMeasure: '1/Month', meterName: 'P4 LRS Disk', armRegionName: 'eastus' }],
        }),
      );

    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const price = await service.getMonthlyPrice({ serviceName: 'Storage', region: 'eastus' });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(price?.meterName).toBe('P4 LRS Disk');
  });

  it('stops paging on a query too broad to yield a meaningful price', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        Items: [{ retailPrice: 1, currencyCode: 'USD', unitOfMeasure: '1 GB', meterName: 'Data Stored', armRegionName: 'eastus' }],
        NextPageLink: 'https://prices.azure.com/api/retail/prices?page=next',
      }),
    );

    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await service.getMonthlyPrice({ serviceName: 'Storage', region: 'eastus' });

    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });

  it('discards truncated results without disabling later queries', async () => {
    const fetchImpl = vi.fn()
      .mockImplementationOnce(async () => jsonResponse({
        Items: [{ retailPrice: 1, currencyCode: 'USD', unitOfMeasure: '1/Month', meterName: 'Disk', armRegionName: 'eastus' }],
        NextPageLink: 'https://prices.azure.com/api/retail/prices?page=2',
      }));
    for (let page = 2; page <= 5; page += 1) {
      fetchImpl.mockResolvedValueOnce(jsonResponse({
        Items: [],
        NextPageLink: `https://prices.azure.com/api/retail/prices?page=${page + 1}`,
      }));
    }
    fetchImpl.mockResolvedValueOnce(jsonResponse({
      Items: [{ retailPrice: 2, currencyCode: 'USD', unitOfMeasure: '1/Month', meterName: 'Disk', armRegionName: 'eastus' }],
    }));
    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });

    expect(await service.getMonthlyPrice({ serviceName: 'Storage', region: 'eastus' })).toBeUndefined();
    expect(service.isUnavailable).toBe(false);
    expect((await service.getMonthlyPrice({ serviceName: 'Other', region: 'eastus' }))?.amount).toBe(2);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });

  it.each([{}, { Items: [], NextPageLink: 123 }, null])('rejects malformed pages: %s', async (payload) => {
    const fetchImpl = vi.fn(async () => jsonResponse(payload));
    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await service.getMonthlyPrice({ serviceName: 'Storage', region: 'eastus' })).toBeUndefined();
    expect(service.isUnavailable).toBe(true);
  });

  it('ignores malformed items and meters with absent or mismatched currency or region', async () => {
    const base = { retailPrice: 1, currencyCode: 'USD', unitOfMeasure: '1/Month', meterName: 'Disk', armRegionName: 'eastus' };
    const fetchImpl = vi.fn(async () => jsonResponse({
      Items: [null, { ...base, currencyCode: undefined }, { ...base, currencyCode: 'BRL' },
        { ...base, armRegionName: undefined }, { ...base, armRegionName: 'westus' },
        { ...base, unitOfMeasure: 42 }, { ...base, meterName: '' }],
    }));
    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await service.getMonthlyPrice({ serviceName: 'Storage', region: 'eastus' })).toBeUndefined();
    expect(service.isUnavailable).toBe(false);
  });

  it('uses regex flags in cache keys and resets stateful patterns between items', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      Items: [
        { retailPrice: 2, currencyCode: 'USD', unitOfMeasure: '1/Month', meterName: 'Disk', productName: 'Storage', armRegionName: 'eastus' },
        { retailPrice: 1, currencyCode: 'USD', unitOfMeasure: '1/Month', meterName: 'Disk', productName: 'Storage', armRegionName: 'eastus' },
      ],
    }));
    const service = new PricingService({ currency: 'usd', fetchImpl: fetchImpl as unknown as typeof fetch });
    const base = { serviceName: 'Storage', region: 'eastus' };
    expect(await service.getMonthlyPrice({ ...base, meterNamePattern: /disk/ })).toBeUndefined();
    expect((await service.getMonthlyPrice({ ...base, meterNamePattern: /disk/i }))?.amount).toBe(1);
    const meterNamePattern = /disk/gi;
    const productNamePattern = /storage/gi;
    meterNamePattern.lastIndex = 2;
    productNamePattern.lastIndex = 2;
    const price = await service.getMonthlyPrice({ ...base, meterNamePattern, productNamePattern });
    expect(price?.amount).toBe(1);
    expect(price?.currency).toBe('USD');
    expect(meterNamePattern.lastIndex).toBe(2);
    expect(productNamePattern.lastIndex).toBe(2);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('rejects non-finite prices and retains positive prices below one cent', async () => {
    const base = { currencyCode: 'USD', unitOfMeasure: '1/Month', meterName: 'Disk', armRegionName: 'eastus' };
    const fetchImpl = vi.fn(async () => jsonResponse({
      Items: [{ ...base, retailPrice: Infinity }, { ...base, retailPrice: NaN }, { ...base, retailPrice: 0.001 }],
    }));
    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });
    expect((await service.getMonthlyPrice({ serviceName: 'Storage', region: 'eastus' }))?.amount).toBe(0.001);
  });

  it('uses the latest effective price per meter across pages, not an old or future rate', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));
      const base = { meterId: 'disk', productId: 'product', skuId: 'sku', currencyCode: 'USD', unitOfMeasure: '1/Month', meterName: 'Disk', armRegionName: 'eastus' };
      const fetchImpl = vi.fn()
        .mockResolvedValueOnce(jsonResponse({
          Items: [{ ...base, retailPrice: 1, effectiveStartDate: '2024-01-01T00:00:00Z' }],
          NextPageLink: 'https://prices.azure.com/api/retail/prices?page=2',
        }))
        .mockResolvedValueOnce(jsonResponse({ Items: [
          { ...base, retailPrice: 0.1, effectiveStartDate: '2026-01-02T00:00:00Z' },
          { ...base, retailPrice: 3, effectiveStartDate: '2025-01-01T00:00:00Z' },
        ] }));
      const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });
      const price = await service.getMonthlyPrice({ serviceName: 'Storage', region: 'eastus' });
      expect(price?.amount).toBe(3);
      expect(price?.effectiveStartDate).toBe('2025-01-01T00:00:00Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])('refreshes cached %s result at the next effective date', async (hasCurrent) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const base = { meterId: 'disk', currencyCode: 'USD', unitOfMeasure: '1/Month', meterName: 'Disk', armRegionName: 'eastus' };
      const fetchImpl = vi.fn(async () => jsonResponse({ Items: [
        ...(hasCurrent ? [{ ...base, retailPrice: 10, effectiveStartDate: '2025-01-01T00:00:00Z' }] : []),
        { ...base, retailPrice: 20, effectiveStartDate: '2026-01-01T01:00:00Z' },
      ] }));
      const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });
      const query = { serviceName: 'Storage', region: 'eastus' };
      expect((await service.getMonthlyPrice(query))?.amount).toBe(hasCurrent ? 10 : undefined);
      vi.setSystemTime(new Date('2026-01-01T00:59:59Z'));
      await service.getMonthlyPrice(query);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date('2026-01-01T01:00:00Z'));
      expect((await service.getMonthlyPrice(query))?.amount).toBe(20);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['missing date', { effectiveStartDate: undefined }],
    ['invalid date', { effectiveStartDate: '2025-02-30T00:00:00Z' }],
    ['missing meter identity', { meterId: undefined }],
    ['missing product identity', { productId: undefined }],
    ['missing SKU identity', { skuId: undefined }],
    ['missing tier', { tierMinimumUnits: undefined }],
    ['invalid tier', { tierMinimumUnits: -1 }],
  ])('does not present a price when a matching record has %s', async (_label, invalid) => {
    const base = { meterId: 'disk', currencyCode: 'USD', unitOfMeasure: '1/Month', meterName: 'Disk', armRegionName: 'eastus' };
    const fetchImpl = vi.fn(async () => jsonResponse({ Items: [
      { ...base, retailPrice: 1 }, { ...base, retailPrice: 2, ...invalid },
    ] }));
    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await service.getMonthlyPrice({ serviceName: 'Storage', region: 'eastus' })).toBeUndefined();
  });

  it('does not use a tiered meter or replace a new unusable rate with its older rate', async () => {
    const base = { currencyCode: 'USD', unitOfMeasure: '1/Month', meterName: 'Disk', armRegionName: 'eastus' };
    const fetchImpl = vi.fn(async () => jsonResponse({ Items: [
      { ...base, meterId: 'tiered', retailPrice: 1, tierMinimumUnits: 0, effectiveStartDate: '2024-01-01T00:00:00Z' },
      { ...base, meterId: 'tiered', retailPrice: 0.1, tierMinimumUnits: 100, effectiveStartDate: '2023-01-01T00:00:00Z' },
      { ...base, meterId: 'changed', retailPrice: 2, effectiveStartDate: '2024-01-01T00:00:00Z' },
      { ...base, meterId: 'changed', retailPrice: 0, effectiveStartDate: '2025-01-01T00:00:00Z' },
    ] }));
    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await service.getMonthlyPrice({ serviceName: 'Storage', region: 'eastus' })).toBeUndefined();
  });

  it('rejects conflicting rates for the same meter and effective date', async () => {
    const base = { meterId: 'disk', currencyCode: 'USD', unitOfMeasure: '1/Month', meterName: 'Disk', armRegionName: 'eastus' };
    const fetchImpl = vi.fn(async () => jsonResponse({ Items: [
      { ...base, retailPrice: 1 }, { ...base, retailPrice: 2 },
    ] }));
    const service = new PricingService({ fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(await service.getMonthlyPrice({ serviceName: 'Storage', region: 'eastus' })).toBeUndefined();
  });
});
