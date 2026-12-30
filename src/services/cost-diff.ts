import { readFile } from 'node:fs/promises';

import type { ComparisonScope, CostDelta, CostDiff, CostSummary, IdleResource } from '@/models';
import { ComparisonScopeSchema, CostDiffSchema, CostSummarySchema, IdleResourceSchema } from '@/models';
import { ValidationError } from '@/utils/errors';

/**
 * Minimal shape read back from a previously generated report.
 */
export type ReportSnapshot = {
  generatedAt: string;
  subscriptionId: string;
  costs: CostSummary;
  idleResources: IdleResource[];
  comparisonScope?: ComparisonScope;
};

const EMBEDDED_DATA_PATTERN =
  /<script id="report-data" type="application\/json">([\s\S]*?)<\/script>/;

const MAX_BUCKET_ROWS = 12;

/**
 * Compares the current run against a previously generated report, answering the
 * shows differences between queried windows by service and resource group.
 */
export class CostDiffService {
  /**
   * Reads a snapshot from a previously generated HTML report or from a raw JSON
   * snapshot file. Accepting the HTML directly means users can diff against the
   * exact artifact they already keep, with no extra bookkeeping.
   */
  public async loadSnapshot(filePath: string): Promise<ReportSnapshot> {
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch {
      throw new ValidationError(`Não foi possível ler o relatório anterior em "${filePath}".`);
    }

    const embedded = EMBEDDED_DATA_PATTERN.exec(raw);
    const payload = embedded?.[1] ?? raw;

    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      throw new ValidationError(
        `O arquivo "${filePath}" não é um relatório válido do Azure Cost Analyzer.`,
      );
    }

    return this.toSnapshot(parsed, filePath);
  }

  /**
   * Produces the delta between a previous snapshot and the current run.
   */
  public compare(previous: ReportSnapshot, current: ReportSnapshot): CostDiff {
    this.assertComparable(previous, current);
    const totalDelta = current.costs.totalAmount - previous.costs.totalAmount;

    const previousIdleIds = new Set(previous.idleResources.map((idle) => idle.resource.id.toLowerCase()));
    const currentIdleIds = new Set(current.idleResources.map((idle) => idle.resource.id.toLowerCase()));

    const nameById = new Map<string, string>();
    for (const idle of [...previous.idleResources, ...current.idleResources]) {
      nameById.set(idle.resource.id.toLowerCase(), idle.resource.name);
    }

    return CostDiffSchema.parse({
      previousGeneratedAt: previous.generatedAt,
      previousPeriod: previous.costs.period,
      currentPeriod: current.costs.period,
      totalPrevious: Number(previous.costs.totalAmount.toFixed(2)),
      totalCurrent: Number(current.costs.totalAmount.toFixed(2)),
      totalDelta: Number(totalDelta.toFixed(2)),
      totalPercentChange: this.percentChange(previous.costs.totalAmount, current.costs.totalAmount),
      currency: current.costs.currency,
      byService: this.diffBuckets(previous.costs.byService, current.costs.byService),
      byResourceGroup: this.diffBuckets(previous.costs.byResourceGroup, current.costs.byResourceGroup),
      idleCountPrevious: previous.idleResources.length,
      idleCountCurrent: current.idleResources.length,
      newIdleResources: [...currentIdleIds]
        .filter((id) => !previousIdleIds.has(id))
        .map((id) => nameById.get(id) ?? id),
      resolvedIdleResources: [...previousIdleIds]
        .filter((id) => !currentIdleIds.has(id))
        .map((id) => nameById.get(id) ?? id),
    });
  }

  private assertComparable(previous: ReportSnapshot, current: ReportSnapshot): void {
    const previousScope = ComparisonScopeSchema.safeParse(previous.comparisonScope);
    const currentScope = ComparisonScopeSchema.safeParse(current.comparisonScope);
    if (!previousScope.success || !currentScope.success) {
      throw new ValidationError('Escopo comparável indisponível: relatórios anteriores sem metadados de assinaturas e cobertura não podem ser comparados.');
    }
    if (
      !previousScope.data.costQueriesComplete || !currentScope.data.costQueriesComplete ||
      !previousScope.data.detectorCoverageComplete || !currentScope.data.detectorCoverageComplete
    ) {
      throw new ValidationError('A comparação exige consultas de custo e detecção completas em ambos os relatórios.');
    }
    const normalize = (scope: ComparisonScope): string[] => {
      const ids = scope.subscriptionIds.map((id) => id.toLowerCase());
      if (new Set(ids).size !== ids.length) {
        throw new ValidationError('O escopo contém assinaturas duplicadas; a comparação não é confiável.');
      }
      return ids.sort();
    };
    if (JSON.stringify(normalize(previousScope.data)) !== JSON.stringify(normalize(currentScope.data))) {
      throw new ValidationError('As assinaturas selecionadas diferem entre os relatórios.');
    }
    if (
      !CostSummarySchema.safeParse(previous.costs).success ||
      !CostSummarySchema.safeParse(current.costs).success ||
      previous.costs.currency.toUpperCase() !== current.costs.currency.toUpperCase()
    ) {
      throw new ValidationError('Dados de custo inválidos ou moedas diferentes; valores não podem ser comparados.');
    }
  }

  /**
   * Computes per-bucket deltas, keeping only the largest absolute movements so
   * the report highlights signal instead of listing every long-tail entry.
   */
  private diffBuckets(
    previous: Record<string, number>,
    current: Record<string, number>,
  ): CostDelta[] {
    const keys = new Set([...Object.keys(previous), ...Object.keys(current)]);

    return [...keys]
      .map((key) => {
        const previousValue = previous[key] ?? 0;
        const currentValue = current[key] ?? 0;
        return {
          key,
          previous: Number(previousValue.toFixed(2)),
          current: Number(currentValue.toFixed(2)),
          delta: Number((currentValue - previousValue).toFixed(2)),
          percentChange: this.percentChange(previousValue, currentValue),
        };
      })
      .filter((entry) => entry.delta !== 0)
      .sort((left, right) => Math.abs(right.delta) - Math.abs(left.delta))
      .slice(0, MAX_BUCKET_ROWS);
  }

  /**
   * Relative change is not reported for nonpositive baselines or negative results.
   */
  private percentChange(previous: number, current: number): number | null {
    if (previous <= 0 || current < 0) {
      return null;
    }
    return Number((((current - previous) / previous) * 100).toFixed(2));
  }

  private toSnapshot(parsed: unknown, filePath: string): ReportSnapshot {
    if (typeof parsed !== 'object' || parsed === null) {
      throw new ValidationError(`O relatório anterior "${filePath}" está vazio ou corrompido.`);
    }

    const candidate = parsed as Partial<ReportSnapshot>;
    const costs = CostSummarySchema.safeParse(candidate.costs);
    if (
      !costs.success || !Array.isArray(candidate.idleResources) ||
      typeof candidate.generatedAt !== 'string' || Number.isNaN(Date.parse(candidate.generatedAt))
    ) {
      throw new ValidationError(
        `O relatório anterior "${filePath}" não contém dados de custo comparáveis.`,
      );
    }
    const idleResources: IdleResource[] = [];
    for (const item of candidate.idleResources) {
      const parsedItem = IdleResourceSchema.safeParse(item);
      if (!parsedItem.success) {
        throw new ValidationError(`O relatório anterior "${filePath}" contém achados inválidos.`);
      }
      idleResources.push(parsedItem.data);
    }
    const scope = ComparisonScopeSchema.safeParse(candidate.comparisonScope);

    return {
      generatedAt: candidate.generatedAt,
      subscriptionId: typeof candidate.subscriptionId === 'string' ? candidate.subscriptionId : 'desconhecido',
      costs: costs.data,
      idleResources,
      ...(scope.success ? { comparisonScope: scope.data } : {}),
    };
  }
}
