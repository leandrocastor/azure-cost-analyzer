import { CostManagementClient } from '@azure/arm-costmanagement';

import type {
  CostAnomaly,
  CostAnomalyRootCause,
  CostEntry,
  CostForecast,
  CostSummary,
  CostTrend,
} from '@/models';
import {
  CostAnomalySchema,
  CostEntrySchema,
  CostForecastSchema,
  CostSummarySchema,
  CostTrendSchema,
} from '@/models';
import { AzureClientService } from '@/services/azure-client';
import { Cache } from '@/utils/cache';
import { AzureApiError } from '@/utils/errors';
import { createLogger } from '@/utils/logger';
import { QpuLimiter, costManagementQpuLimiter } from '@/utils/qpu-limiter';
import { getRetryAfterMs, getStatusCode, isThrottlingError } from '@/utils/retry';

type CostGroupBy = 'service' | 'resource-group' | 'location' | 'tags';

/**
 * Actual billed cost per resource, broken down by calendar month. Resource IDs are
 * stored lowercased so lookups are immune to the casing differences between the
 * billing and the management APIs.
 */
export type ResourceCostLedger = {
  currency: string;
  /** Months with billed rows, sorted ascending, as YYYY-MM. */
  months: string[];
  /** Every month covered by the query, including months with no billed rows. */
  coveredMonths?: string[];
  /** Fully queried calendar months that have ended, not necessarily finalized invoices. */
  completeMonths?: string[];
  resources: Record<string, Record<string, number>>;
};

/** A query with no billing rows cannot establish a currency. */
export type ResourceCostQueryResult = Omit<ResourceCostLedger, 'currency'> & {
  currency: string | null;
};

export type TaggedCostEntry = {
  period: string;
  tagValue: string;
  amount: number;
  currency: string;
};

/**
 * Marks a dimension that was not part of the query grouping, so it can be dropped
 * from the summary instead of being reported as a real cost bucket.
 */
const UNAVAILABLE_DIMENSION = '__unavailable__';

/**
 * Azure returns an empty dimension for charges that legitimately belong to no
 * resource group or location, such as subscription-level fees. They are real costs
 * and must stay visible in the report under an explicit bucket.
 */
const UNASSIGNED_DIMENSION = 'sem atribuição';

/**
 * Explains a cost query failure in terms the operator can act on. Being throttled
 * and lacking permission produce the same "no costs" outcome but require opposite
 * responses, so they must never be reported with the same generic message.
 */
const describeCostQueryFailure = (error: unknown): string => {
  const statusCode = getStatusCode(error);

  if (isThrottlingError(error)) {
    return 'Limite de consultas do Cost Management atingido (HTTP 429). A cota é por tenant e considera 1 unidade por mês de dados consultado; reduza --period ou aguarde alguns minutos antes de rodar novamente.';
  }

  if (statusCode === 403 || statusCode === 401) {
    return 'Sem permissão para consultar custos nesta assinatura. É necessário o papel Cost Management Reader (ou Reader) no escopo da assinatura.';
  }

  if (statusCode === 404) {
    return 'Escopo não encontrado ou sem dados de custo. Assinaturas de benefício, como MSDN e Visual Studio, podem não expor custos pela API de Cost Management.';
  }

  const detail = error instanceof Error ? error.message : 'erro desconhecido';
  return `Falha ao consultar os custos no Azure: ${detail}`;
};

type QueryColumn = {
  name?: string;
};

type QueryResult = {
  columns?: QueryColumn[];
  rows?: unknown[][];
  nextLink?: string;
};

type CostQueryClient = {
  query: {
    usage: (scope: string, parameters: Record<string, unknown>) => Promise<QueryResult>;
  };
};

const addToBucket = (bucket: Record<string, number>, key: string, value: number): void => {
  bucket[key] = (bucket[key] ?? 0) + value;
};

const formatMonth = (date: Date): string =>
  `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;

/**
 * Queries Azure Cost Management and converts raw data into analyzable cost models.
 */
export class CostAnalyzerService {
  private readonly logger = createLogger({ service: 'cost-analyzer' });
  private readonly cache = new Cache<unknown>(15 * 60 * 1000);

  public constructor(
    private readonly azureClient = new AzureClientService(),
    private readonly qpuLimiter: QpuLimiter = costManagementQpuLimiter,
  ) {}

  /**
   * Queries summarized cost data for a period and grouping dimension.
   */
  public async queryCosts(
    subscriptionId: string,
    startDate: string,
    endDate: string,
    groupBy: CostGroupBy,
  ): Promise<CostSummary> {
    const cacheKey = `${subscriptionId}:${startDate}:${endDate}:${groupBy}`;
    const cached = this.cache.get(cacheKey);
    if (cached) {
      return CostSummarySchema.parse(cached);
    }

    const scope = `/subscriptions/${subscriptionId}`;
    try {
      const result = await this.queryAllPages(
        scope,
        {
          type: 'ActualCost',
          timeframe: 'Custom',
          timePeriod: {
            from: new Date(startDate),
            to: new Date(endDate),
          },
          dataset: {
            // The summary only needs totals per dimension; daily granularity would
            // multiply the payload without adding anything the report uses.
            granularity: 'None',
            aggregation: {
              totalCost: {
                name: 'PreTaxCost',
                function: 'Sum',
              },
            },
            // The API accepts at most two groupings per query.
            grouping: this.resolveGrouping(groupBy),
          },
        },
        startDate,
        endDate,
      );

      const summary = this.toSummary(result, startDate, endDate);
      this.cache.set(cacheKey, summary);
      return summary;
    } catch (error: unknown) {
      this.logger.error('Azure cost query failed', {
        error: error instanceof Error ? error.message : 'unknown',
      });
      throw new AzureApiError(describeCostQueryFailure(error), getStatusCode(error) ?? 500, error);
    }
  }

  /**
   * Returns what each resource actually cost, month by month, for the analyzed period.
   *
   * The idle detectors reason about utilization and list prices, which is a projection.
   * This is the invoice. Without it the report claims savings on resources that are
   * billed at zero, such as an App Service on the F1 Free tier, and a single wrong
   * number of that kind is enough for an executive audience to discard the whole report.
   */
  public async queryResourceCosts(
    subscriptionId: string,
    startDate: string,
    endDate: string,
  ): Promise<ResourceCostQueryResult> {
    const cacheKey = `${subscriptionId}:${startDate}:${endDate}:resource-monthly`;
    const cached = this.cache.get(cacheKey);
    if (cached) {
      return cached as ResourceCostQueryResult;
    }

    const scope = `/subscriptions/${subscriptionId}`;
    try {
      const result = await this.queryAllPages(
        scope,
        {
          type: 'ActualCost',
          timeframe: 'Custom',
          timePeriod: {
            from: new Date(startDate),
            to: new Date(endDate),
          },
          dataset: {
            // Monthly granularity is what makes "it used to cost and no longer
            // does" visible. Daily would multiply the payload for no extra insight.
            granularity: 'Monthly',
            aggregation: {
              totalCost: {
                name: 'PreTaxCost',
                function: 'Sum',
              },
            },
            grouping: [{ type: 'Dimension', name: 'ResourceId' }],
          },
        },
        startDate,
        endDate,
      );

      const ledger = this.toResourceLedger(result, startDate, endDate);
      this.cache.set(cacheKey, ledger);
      return ledger;
    } catch (error: unknown) {
      this.logger.error('Azure per-resource cost query failed', {
        error: error instanceof Error ? error.message : 'unknown',
      });
      throw new AzureApiError(describeCostQueryFailure(error), getStatusCode(error) ?? 500, error);
    }
  }

  /**
   * Queries historical Azure charges by a named tag key. Cost Management applies
   * the tag grouping to billing records for each month, avoiding retrospective
   * attribution through today's resource-tag state.
   */
  public async queryCostsByTag(
    subscriptionId: string,
    startDate: string,
    endDate: string,
    tagKey: string,
    tagValues: string[],
  ): Promise<TaggedCostEntry[]> {
    const values = [...new Set(tagValues.map((value) => value.trim()).filter(Boolean))].sort();
    if (values.length === 0) return [];
    const cacheKey = `${subscriptionId}:${startDate}:${endDate}:tag:${tagKey.toLowerCase()}:${JSON.stringify(values)}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached as TaggedCostEntry[];

    const scope = `/subscriptions/${subscriptionId}`;
    try {
      const result = await this.queryAllPages(
        scope,
        {
          type: 'ActualCost',
          timeframe: 'Custom',
          timePeriod: { from: new Date(startDate), to: new Date(endDate) },
          dataset: {
            granularity: 'Monthly',
            aggregation: { totalCost: { name: 'PreTaxCost', function: 'Sum' } },
            grouping: [{ type: 'TagKey', name: tagKey }],
            filter: { tags: { name: tagKey, operator: 'In', values } },
          },
        },
        startDate,
        endDate,
      );

      const columns = (result.columns ?? []).map((column) => column.name ?? '');
      const excluded = new Set([
        'pretaxcost',
        'cost',
        'totalcost',
        'usagedate',
        'billingmonth',
        'date',
        'currency',
        'billingcurrency',
      ]);
      const tagColumn = columns.find((column) => !excluded.has(column.toLowerCase()));
      if ((result.rows?.length ?? 0) > 0 && !tagColumn) {
        throw new Error(`Cost Management returned no tag-value column for "${tagKey}".`);
      }

      const entries: TaggedCostEntry[] = [];
      for (const row of result.rows ?? []) {
        const period = this.readMonth(row, columns);
        const tagValue = tagColumn ? this.readColumn(row, columns, [tagColumn]) : undefined;
        const amount = this.readAmount(row, columns);
        const currency = this.readCurrency(row, columns);
        if (!period || !tagValue) {
          throw new Error(
            `Cost Management returned an incomplete tagged-cost row for "${tagKey}".`,
          );
        }
        entries.push({ period, tagValue, amount, currency });
      }
      this.cache.set(cacheKey, entries);
      return entries;
    } catch (error: unknown) {
      this.logger.error('Azure tagged cost query failed', {
        subscriptionId,
        tagKey,
        error: error instanceof Error ? error.message : 'unknown',
      });
      throw new AzureApiError(
        `Failed to query historical costs for tag "${tagKey}": ${error instanceof Error ? error.message : 'unknown error'}`,
        getStatusCode(error) ?? 500,
        error,
      );
    }
  }

  /**
   * Folds the grouped rows into a per-resource, per-month ledger. Resource IDs are
   * lowercased because Azure is inconsistent about their casing between the billing
   * and the management APIs, and a casing mismatch would look like a missing charge.
   */
  private toResourceLedger(
    result: QueryResult,
    startDate: string,
    endDate: string,
  ): ResourceCostQueryResult {
    const columns = (result.columns ?? []).map((column) => column.name ?? '');
    const rows = result.rows ?? [];
    const currencies = rows.map((row) => this.readCurrency(row, columns));
    this.assertSingleCurrency(currencies);
    const resources: Record<string, Record<string, number>> = {};
    const months = new Set<string>();
    const coveredMonths = new Set<string>();
    const completeMonths = new Set<string>();
    const start = new Date(startDate);
    const end = new Date(endDate);
    for (
      const month = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
      month <= end;
      month.setUTCMonth(month.getUTCMonth() + 1)
    ) {
      coveredMonths.add(month.toISOString().slice(0, 7));
      const monthEnd = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 0));
      if (month >= start && monthEnd <= end && formatMonth(month) < formatMonth(new Date())) {
        completeMonths.add(formatMonth(month));
      }
    }
    for (const row of rows) {
      const amount = this.readAmount(row, columns);
      const month = this.readMonth(row, columns);
      if (!month) throw new Error('Cost Management returned a resource-cost row with an invalid month.');
      const resourceId = this.readColumn(row, columns, ['ResourceId']);
      if (!resourceId) {
        // Subscription-level charges carry no resource ID and cannot be reconciled
        // against a specific finding.
        continue;
      }

      months.add(month);

      const bucket = (resources[resourceId.toLowerCase()] ??= {});
      bucket[month] = (bucket[month] ?? 0) + amount;
    }

    return {
      currency: currencies[0] ?? null,
      months: [...months].sort(),
      coveredMonths: [...coveredMonths].sort(),
      completeMonths: [...completeMonths].sort(),
      resources,
    };
  }

  /**
   * Normalizes the period column to YYYY-MM. Cost Management returns it either as an
   * ISO timestamp or as the numeric form YYYYMMDD depending on the granularity.
   */
  private readMonth(row: unknown[], columns: string[]): string | undefined {
    const raw = this.readColumn(row, columns, ['UsageDate', 'BillingMonth', 'Date']);
    if (!raw) {
      return undefined;
    }

    if (/^\d{6}(\d{2})?$/.test(raw)) {
      const year = Number(raw.slice(0, 4));
      const month = Number(raw.slice(4, 6));
      const day = raw.length === 8 ? Number(raw.slice(6, 8)) : 1;
      const date = new Date(Date.UTC(year, month - 1, day));
      if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
        return undefined;
      }
      return formatMonth(date);
    }

    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? undefined : formatMonth(parsed);
  }

  /**
   * Returns normalized daily cost entries for the requested trailing month window.
   * Accepts an explicit subscription id override so tenant-wide runs can query
   * each subscription in turn, the same way queryCosts/queryResourceCosts do.
   */
  public async getCostsByPeriod(months: number, subscriptionId?: string): Promise<CostEntry[]> {
    const now = new Date();
    const start = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - Math.max(0, months - 1), 1),
    );
    try {
      const result = await this.queryAllPages(
        `/subscriptions/${this.azureClient.getSubscriptionId(subscriptionId)}`,
        {
          type: 'ActualCost',
          timeframe: 'Custom',
          timePeriod: {
            from: start,
            to: now,
          },
          dataset: {
            // Monthly buckets are enough for trend analysis and keep the payload small.
            granularity: 'Monthly',
            aggregation: {
              totalCost: {
                name: 'PreTaxCost',
                function: 'Sum',
              },
            },
            // The API accepts at most two groupings per query.
            grouping: [
              { type: 'Dimension', name: 'ServiceName' },
              { type: 'Dimension', name: 'ResourceGroup' },
            ],
          },
        },
        start.toISOString(),
        now.toISOString(),
      );

      return this.toEntries(result);
    } catch (error: unknown) {
      throw new AzureApiError(
        `Failed to fetch cost history: ${error instanceof Error ? error.message : 'unknown'}`,
        500,
        error,
      );
    }
  }

  /**
   * Calculates month-over-month cost trends.
   */
  public async analyzeTrends(months: number): Promise<CostTrend[]> {
    const entries = await this.getCostsByPeriod(months);
    const byMonth = new Map<string, number>();

    for (const entry of entries) {
      const key = entry.date.slice(0, 7);
      byMonth.set(key, (byMonth.get(key) ?? 0) + entry.amount);
    }

    const ordered = Array.from(byMonth.entries()).sort(([a], [b]) => a.localeCompare(b));
    return ordered.map(([period, amount], index) => {
      const previousAmount = ordered[index - 1]?.[1] ?? amount;
      const percentChange =
        previousAmount === 0 ? 0 : ((amount - previousAmount) / previousAmount) * 100;
      return CostTrendSchema.parse({ period, amount, percentChange });
    });
  }

  /**
   * Detects spikes against at least three preceding consecutive closed months.
   */
  public detectAnomalies(entries: CostEntry[]): CostAnomaly[] {
    this.assertSingleCurrency(entries.map((entry) => entry.currency));
    const closedEntries = entries
      .map((entry) => ({ ...entry, date: entry.date.slice(0, 7) }))
      .filter((entry) => /^\d{4}-(0[1-9]|1[0-2])$/.test(entry.date) && entry.date < formatMonth(new Date()));
    const monthlyTotals = this.sumByKey(closedEntries, (entry) => entry.date);
    const months = [...monthlyTotals.keys()].sort();
    if (months.length < 4) {
      return [];
    }

    return months
      .map((month, index) => {
        const baseline = months.slice(Math.max(0, index - 5), index);
        if (baseline.length < 3) return null;
        const monthNumber = (value: string): number =>
          Number(value.slice(0, 4)) * 12 + Number(value.slice(5, 7));
        if ([...baseline, month].some((value, i, all) =>
          i > 0 && monthNumber(value) - monthNumber(all[i - 1] ?? '') !== 1,
        )) return null;
        const amounts = baseline.map((value) => monthlyTotals.get(value) ?? 0);
        const average = amounts.reduce((sum, amount) => sum + amount, 0) / amounts.length;
        const variance = amounts.reduce((sum, amount) => sum + (amount - average) ** 2, 0) / amounts.length;
        const standardDeviation = Math.sqrt(variance);
        const amount = monthlyTotals.get(month) ?? 0;
        const delta = amount - average;
        // A flat baseline has no defined z-score; require a material increase.
        const deviation = standardDeviation === 0 ? null : delta / standardDeviation;
        if (deviation === null
          ? delta <= 1 || delta <= Math.abs(average) * 0.2
          : deviation <= 2) {
          return null;
        }

        const comparisonEntries = closedEntries.filter((entry) => baseline.includes(entry.date) || entry.date === month);
        const byServicePerMonth = this.sumByMonthAndKey(comparisonEntries, (entry) => entry.service);
        const byResourceGroupPerMonth = this.sumByMonthAndKey(comparisonEntries, (entry) => entry.resourceGroup);
        const rootCauses = [
          ...this.buildRootCauses('service', month, byServicePerMonth, amount - average),
          ...this.buildRootCauses(
            'resourceGroup',
            month,
            byResourceGroupPerMonth,
            amount - average,
          ),
        ];

        return {
          date: month,
          amount,
          expectedAmount: average,
          deviation,
          severity: deviation === null || deviation > 3 ? 'high' : deviation > 2.5 ? 'medium' : 'low',
          rootCauses,
        } satisfies CostAnomaly;
      })
      .filter((item): item is CostAnomaly => item !== null)
      .map((item) => CostAnomalySchema.parse(item));
  }

  /**
   * Sums entry amounts grouped by an arbitrary key extractor.
   */
  private sumByKey(entries: CostEntry[], keyOf: (entry: CostEntry) => string): Map<string, number> {
    const totals = new Map<string, number>();
    for (const entry of entries) {
      const key = keyOf(entry);
      totals.set(key, (totals.get(key) ?? 0) + entry.amount);
    }
    return totals;
  }

  /**
   * Sums entry amounts grouped by month and then by an arbitrary dimension key,
   * used to attribute an anomalous month's spike to the service or resource
   * group that drove it.
   */
  private sumByMonthAndKey(
    entries: CostEntry[],
    keyOf: (entry: CostEntry) => string,
  ): Map<string, Map<string, number>> {
    const byMonth = new Map<string, Map<string, number>>();
    for (const entry of entries) {
      const key = keyOf(entry);
      const bucket = byMonth.get(entry.date) ?? new Map<string, number>();
      bucket.set(key, (bucket.get(key) ?? 0) + entry.amount);
      byMonth.set(entry.date, bucket);
    }
    return byMonth;
  }

  /**
   * Finds which keys of a dimension (service or resource group) contributed the
   * most to the delta between an anomalous month and the average, ranked by
   * absolute contribution and capped to the top 2 so the report stays readable.
   */
  private buildRootCauses(
    dimension: 'service' | 'resourceGroup',
    anomalyMonth: string,
    byMonthAndKey: Map<string, Map<string, number>>,
    totalDelta: number,
  ): CostAnomalyRootCause[] {
    const monthsWithData = [...byMonthAndKey.entries()];
    const anomalyBucket = byMonthAndKey.get(anomalyMonth);
    if (!anomalyBucket || monthsWithData.length < 2 || totalDelta === 0) {
      return [];
    }

    const otherMonths = monthsWithData.filter(([month]) => month !== anomalyMonth);
    const keys = new Set(monthsWithData.flatMap(([, bucket]) => [...bucket.keys()]));

    const contributions = [...keys]
      .map((key) => {
        const amountOnAnomalyDate = anomalyBucket.get(key) ?? 0;
        const averageAmount =
          otherMonths.length > 0
            ? otherMonths.reduce((sum, [, bucket]) => sum + (bucket.get(key) ?? 0), 0) /
              otherMonths.length
            : 0;
        const deltaAmount = amountOnAnomalyDate - averageAmount;
        return { key, amountOnAnomalyDate, averageAmount, deltaAmount };
      })
      .filter((item) => item.deltaAmount > 0)
      .sort((left, right) => right.deltaAmount - left.deltaAmount)
      .slice(0, 2);

    return contributions.map((item) => ({
      dimension,
      key: item.key,
      amountOnAnomalyDate: Number(item.amountOnAnomalyDate.toFixed(2)),
      averageAmount: Number(item.averageAmount.toFixed(2)),
      deltaAmount: Number(item.deltaAmount.toFixed(2)),
      shareOfTotalDelta: Number(Math.min(1, Math.max(0, item.deltaAmount / totalDelta)).toFixed(4)),
    }));
  }

  /**
   * Forecasts monthly costs using trailing average growth.
   */
  public async forecastCosts(months: 3 | 6 | 12): Promise<CostForecast[]> {
    const trends = (await this.analyzeTrends(Math.max(months, 6)))
      .filter((trend) => trend.period < formatMonth(new Date()));
    if (trends.length < 3) {
      return [];
    }
    const isConsecutive = trends.every((trend, index) => {
      if (index === 0) return true;
      const previous = trends[index - 1]?.period ?? '';
      return Number(trend.period.slice(0, 4)) * 12 + Number(trend.period.slice(5, 7)) -
        (Number(previous.slice(0, 4)) * 12 + Number(previous.slice(5, 7))) === 1;
    });
    if (!isConsecutive) {
      return [];
    }

    const growthRates = trends.slice(1).map((trend) => trend.percentChange / 100);
    const avgGrowth =
      growthRates.length > 0
        ? growthRates.reduce((sum, rate) => sum + rate, 0) / growthRates.length
        : 0;
    const last = trends[trends.length - 1];
    if (!last) {
      return [];
    }
    const forecasts: CostForecast[] = [];
    let currentAmount = last.amount;

    for (let index = 1; index <= months; index += 1) {
      currentAmount = Math.max(0, currentAmount * (1 + avgGrowth));
      const futureDate = new Date(
        Date.UTC(
          Number.parseInt(last.period.slice(0, 4), 10),
          Number.parseInt(last.period.slice(5, 7), 10) - 1 + index,
          1,
        ),
      );
      forecasts.push(
        CostForecastSchema.parse({
          period: formatMonth(futureDate),
          // A projection below zero is not meaningful for planning, so it is floored.
          forecastAmount: Number(Math.max(0, currentAmount).toFixed(2)),
          confidence: null,
          trend: avgGrowth > 0.02 ? 'up' : avgGrowth < -0.02 ? 'down' : 'flat',
        }),
      );
    }

    return forecasts;
  }

  private resolveGroupBy(groupBy: CostGroupBy): string {
    const mapping: Record<CostGroupBy, string> = {
      service: 'ServiceName',
      'resource-group': 'ResourceGroup',
      location: 'ResourceLocation',
      tags: 'TagKey',
    };
    return mapping[groupBy];
  }

  /**
   * Builds the grouping clause. The API accepts at most two groupings, so the
   * requested dimension is paired with a complementary one to fill more of the
   * report from a single request instead of spending extra QPU on another call.
   */
  private resolveGrouping(groupBy: CostGroupBy): { type: string; name: string }[] {
    const primary = this.resolveGroupBy(groupBy);
    const companion: Partial<Record<CostGroupBy, string>> = {
      service: 'ResourceGroup',
      'resource-group': 'ServiceName',
      location: 'ServiceName',
    };

    const secondary = companion[groupBy];
    const dimensions = secondary ? [primary, secondary] : [primary];
    return dimensions.map((name) => ({ type: 'Dimension', name }));
  }

  private toSummary(result: QueryResult, startDate: string, endDate: string): CostSummary {
    const entries = this.toEntries(result);
    const first = entries[0];
    if (!first) {
      throw new Error('Cost Management returned no rows; the billing currency and total cannot be confirmed.');
    }
    const summary: CostSummary = {
      period: `${startDate}..${endDate}`,
      totalAmount: 0,
      currency: first.currency,
      byService: {},
      byResourceGroup: {},
      byLocation: {},
    };

    for (const entry of entries) {
      summary.totalAmount += entry.amount;
      // A dimension that was not part of the grouping carries no real value, so it
      // is omitted instead of being charted as a bogus catch-all bucket.
      addToBucket(summary.byService, entry.service, entry.amount);
      addToBucket(summary.byResourceGroup, entry.resourceGroup, entry.amount);
      addToBucket(summary.byLocation, entry.location, entry.amount);
    }

    delete summary.byService[UNAVAILABLE_DIMENSION];
    delete summary.byResourceGroup[UNAVAILABLE_DIMENSION];
    delete summary.byLocation[UNAVAILABLE_DIMENSION];

    return CostSummarySchema.parse({
      ...summary,
      totalAmount: Number(summary.totalAmount.toFixed(2)),
    });
  }

  private toEntries(result: QueryResult): CostEntry[] {
    const columns = (result.columns ?? []).map((column) => column.name ?? '');
    const rows = result.rows ?? [];
    const entries: CostEntry[] = [];
    for (const row of rows) {
      const hasDateColumn = columns.some((column) => ['UsageDate', 'BillingMonth', 'Date'].includes(column));
      const month = this.readMonth(row, columns);
      if (hasDateColumn && !month) {
        throw new Error('Cost Management returned a cost row with an invalid month.');
      }
      const parsed = CostEntrySchema.safeParse({
        date: month ?? new Date().toISOString().slice(0, 7),
        amount: this.readAmount(row, columns),
        currency: this.readCurrency(row, columns),
        service: this.readDimension(row, columns, ['ServiceName']),
        resourceGroup: this.readDimension(row, columns, ['ResourceGroup']),
        location: this.readDimension(row, columns, ['ResourceLocation']),
        tags: {},
      });

      if (parsed.success) {
        entries.push(parsed.data);
      } else {
        throw new Error('Cost Management returned an invalid cost row.');
      }
    }

    this.assertSingleCurrency(entries.map((entry) => entry.currency));
    return entries;
  }

  private async queryAllPages(
    scope: string,
    parameters: Record<string, unknown>,
    startDate: string,
    endDate: string,
  ): Promise<QueryResult> {
    let continuationUrl: string | undefined;
    // The SDK exposes no continuation parameter for Query. Reuse its serializer,
    // authentication and transport, changing only the URL before each request.
    const client = new CostManagementClient(this.azureClient.getCredential(), {
      additionalPolicies: [
        {
          position: 'perCall',
          policy: {
            name: 'cost-query-continuation',
            sendRequest: async (request, next) => {
              if (continuationUrl) request.url = continuationUrl;
              return next(request);
            },
          },
        },
      ],
    }) as unknown as CostQueryClient;
    const combined: QueryResult = { columns: [], rows: [] };
    const seenTokens = new Set<string>();
    let columnNames: string[] | undefined;
    const endpoint = `https://management.azure.com${scope}/providers/Microsoft.CostManagement/query`;
    do {
      const page = await this.azureClient.executeWithRetry(
        async () => {
          await this.qpuLimiter.acquire(QpuLimiter.estimateCost(startDate, endDate));
          try {
            return await client.query.usage(scope, parameters);
          } catch (error: unknown) {
            if (isThrottlingError(error))
              this.qpuLimiter.penalize(getRetryAfterMs(error) ?? 20_000);
            throw error;
          }
        },
        { maxAttempts: 8, maxDelayMs: 180_000 },
      );
      if (!page || !Array.isArray(page.columns) || !Array.isArray(page.rows)) {
        throw new Error(
          'Cost Management returned an incomplete page; partial results were discarded.',
        );
      }
      const names = page.columns.map((column) => column?.name ?? '');
      if (columnNames && JSON.stringify(names) !== JSON.stringify(columnNames)) {
        throw new Error(
          'Cost Management changed columns between pages; partial results were discarded.',
        );
      }
      if (
        page.rows.length > 0 &&
        (names.some((name) => typeof name !== 'string' || name.trim().length === 0) ||
          new Set(names).size !== names.length ||
          names.length === 0 ||
          page.rows.some((row) => !Array.isArray(row) || row.length !== names.length))
      ) {
        throw new Error(
          'Cost Management returned malformed paginated rows; partial results were discarded.',
        );
      }
      columnNames = names;
      combined.columns = page.columns;
      for (const row of page.rows) combined.rows!.push(row);
      continuationUrl = undefined;
      if (page.nextLink != null) {
        if (typeof page.nextLink !== 'string' || !page.nextLink.trim()) {
          throw new Error(
            'Cost Management returned an invalid continuation link; partial results were discarded.',
          );
        }
        let next: URL;
        try {
          next = new URL(page.nextLink, endpoint);
        } catch {
          throw new Error(
            'Cost Management returned an invalid continuation link; partial results were discarded.',
          );
        }
        const token = next.searchParams.get('$skiptoken');
        if (
          next.origin !== 'https://management.azure.com' ||
          next.pathname.toLowerCase() !== new URL(endpoint).pathname.toLowerCase() ||
          next.username ||
          next.password ||
          next.hash ||
          !token
        ) {
          throw new Error(
            'Cost Management returned an unsafe or unsupported continuation link; partial results were discarded.',
          );
        }
        if (seenTokens.has(token)) {
          throw new Error(
            'Cost Management repeated a continuation token; partial results were discarded.',
          );
        }
        seenTokens.add(token);
        continuationUrl = next.href;
      }
    } while (continuationUrl);
    return combined;
  }

  private assertSingleCurrency(currencies: string[]): void {
    if (new Set(currencies).size > 1) {
      throw new Error(
        'Mixed billing currencies cannot be summed. Analyze subscriptions separately or use investigate for per-currency FOCUS reconciliation.',
      );
    }
  }

  /**
   * Reads a grouped dimension, separating two cases that must not be confused:
   * a dimension that was never requested (and therefore carries no information)
   * from one that Azure legitimately returns blank, such as charges billed at the
   * subscription level that belong to no resource group.
   */
  private readDimension(row: unknown[], columns: string[], names: string[]): string {
    if (!columns.some((column) => names.includes(column))) {
      return UNAVAILABLE_DIMENSION;
    }

    return this.readColumn(row, columns, names) ?? UNASSIGNED_DIMENSION;
  }

  /**
   * Reads a column strictly by name. Positional fallbacks are unsafe here: the
   * Cost Management response only contains the columns that were requested, and
   * their order varies, so guessing by index silently mixes up dimensions.
   * Blank values are reported as missing so callers can apply their own default.
   */
  private readColumn(row: unknown[], columns: string[], names: string[]): string | undefined {
    const index = columns.findIndex((column) => names.includes(column));
    if (index < 0) {
      return undefined;
    }

    const value = row[index];
    if (typeof value !== 'string' && typeof value !== 'number') {
      return undefined;
    }

    const text = String(value).trim();
    return text.length > 0 ? text : undefined;
  }

  private readAmount(row: unknown[], columns: string[]): number {
    const raw = this.readColumn(row, columns, ['PreTaxCost', 'Cost', 'totalCost']);
    const amount = raw === undefined ? NaN : Number(raw);
    if (!Number.isFinite(amount)) {
      throw new Error('Cost Management returned a cost row with a missing or invalid amount.');
    }
    return amount;
  }

  private readCurrency(row: unknown[], columns: string[]): string {
    const currency = this.readColumn(row, columns, ['Currency', 'BillingCurrency']);
    if (!currency || !/^[A-Za-z]{3}$/.test(currency)) {
      throw new Error('Cost Management returned a cost row with a missing or invalid currency.');
    }
    return currency.toUpperCase();
  }
}
