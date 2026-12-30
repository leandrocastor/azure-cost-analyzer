import type { Resource, UnitEconomicsEntry, UnitEconomicsReport } from '@/models';
import { UnitEconomicsReportSchema } from '@/models';
import type { ResourceCostLedger } from '@/services/cost-analyzer';

/**
 * Tag keys tried, in priority order, to answer "cost per what" — the first
 * key with at least one tagged resource is used. Nothing is invented when
 * none of these tags exist: the section is simply omitted from the report.
 */
export const DEFAULT_UNIT_ECONOMICS_TAG_KEYS = [
  'app',
  'App',
  'application',
  'Application',
  'aplicacao',
  'Aplicacao',
  'customer',
  'Customer',
  'cliente',
  'Cliente',
  'project',
  'Project',
  'projeto',
  'Projeto',
];

const MAX_ENTRIES = 15;

const findTagValue = (resource: Resource, tagKeys: string[]): string | undefined => {
  const tags = resource.tags ?? {};
  const normalized = new Map(Object.entries(tags).map(([key, value]) => [key.trim().toLowerCase(), value]));
  for (const candidate of tagKeys) {
    const value = normalized.get(candidate.trim().toLowerCase())?.trim();
    if (value) {
      return value;
    }
  }
  return undefined;
};

/**
 * Groups observed resource costs by current tags, not historical billing tags.
 * The detector inventory and resource-cost query do not cover every charge.
 */
export class UnitEconomicsService {
  private readonly candidateTagKeys: string[];

  public constructor(candidateTagKeys: string[] = DEFAULT_UNIT_ECONOMICS_TAG_KEYS) {
    this.candidateTagKeys = candidateTagKeys;
  }

  public build(
    resources: Resource[],
    ledger: ResourceCostLedger,
    options: { ledgerQueriesComplete?: boolean } = {},
  ): UnitEconomicsReport | undefined {
    const month = ledger.completeMonths?.at(-1);
    if (!month) return undefined;
    const groupTagKey = this.resolveGroupTagKey(resources);
    if (!groupTagKey) {
      return undefined;
    }

    const inventory = new Map<string, Set<string | null>>();
    for (const resource of resources) {
      const id = resource.id.toLowerCase();
      const tags = inventory.get(id) ?? new Set<string | null>();
      tags.add(findTagValue(resource, [groupTagKey]) ?? null);
      inventory.set(id, tags);
    }

    const billed = new Map<string, number>();
    for (const [resourceId, months] of Object.entries(ledger.resources)) {
      const amount = months[month];
      if (amount === undefined) continue;
      if (!Number.isFinite(amount)) throw new Error(`Invalid resource cost for ${month}.`);
      const id = resourceId.toLowerCase();
      if (billed.has(id)) throw new Error(`Duplicate resource cost ID for ${month}.`);
      billed.set(id, amount);
    }

    const byKey = new Map<string, { monthlyCost: number; resourceCount: number; billedResourceCount: number }>();
    let untaggedMonthlyCost = 0;
    let untaggedResourceCount = 0;
    let untaggedBilledCount = 0;
    let missingCostResourceCount = 0;
    let conflictingTagResourceCount = 0;
    let conflictingTagBilledCost = 0;
    let hasNegativeTaggedCost = false;

    for (const [id, tags] of inventory) {
      const monthlyCost = billed.get(id);
      if (monthlyCost === undefined) missingCostResourceCount += 1;
      if (tags.size > 1) {
        conflictingTagResourceCount += 1;
        if (monthlyCost !== undefined) conflictingTagBilledCost += monthlyCost;
        continue;
      }
      const tagValue = tags.values().next().value;
      if (tagValue == null) {
        if (monthlyCost !== undefined) {
          untaggedMonthlyCost += monthlyCost;
          untaggedBilledCount += 1;
        }
        untaggedResourceCount += 1;
        continue;
      }

      const bucket = byKey.get(tagValue) ?? { monthlyCost: 0, resourceCount: 0, billedResourceCount: 0 };
      if (monthlyCost !== undefined) {
        bucket.monthlyCost += monthlyCost;
        bucket.billedResourceCount += 1;
        if (monthlyCost < 0) hasNegativeTaggedCost = true;
      }
      bucket.resourceCount += 1;
      byKey.set(tagValue, bucket);
    }

    const groups = [...byKey.values()];
    const taggedBilledCount = groups.reduce((sum, item) => sum + item.billedResourceCount, 0);
    const taggedTotal = groups.reduce((sum, item) => sum + item.monthlyCost, 0);
    let unmatchedBilledResourceCount = 0;
    let unmatchedBilledCost = 0;
    let ledgerMonthlyCost = 0;
    for (const [id, amount] of billed) {
      ledgerMonthlyCost += amount;
      if (!inventory.has(id)) {
        unmatchedBilledResourceCount += 1;
        unmatchedBilledCost += amount;
      }
    }

    const entries: UnitEconomicsEntry[] = [...byKey.entries()]
      .map(([key, item]) => ({
        key,
        monthlyCost: item.billedResourceCount > 0 ? item.monthlyCost : null,
        resourceCount: item.resourceCount,
        billedResourceCount: item.billedResourceCount,
        shareOfTaggedTotal: item.billedResourceCount > 0 && taggedTotal > 0 && !hasNegativeTaggedCost
          ? Math.min(1, Math.max(0, item.monthlyCost / taggedTotal))
          : null,
      }))
      .sort((left, right) => {
        if (left.monthlyCost === null) return right.monthlyCost === null ? 0 : 1;
        if (right.monthlyCost === null) return -1;
        return right.monthlyCost - left.monthlyCost;
      })
      .slice(0, MAX_ENTRIES);

    const summary = `Custos por recurso observados em ${month}, agrupados pela tag atual "${groupTagKey}" do inventário limitado aos detectores. As tags podem ter mudado desde a cobrança; linhas sem ResourceId não constam deste detalhamento. Ausência de linha por recurso não comprova custo zero. ${
      options.ledgerQueriesComplete === true
        ? 'Consultas por recurso concluídas para as assinaturas selecionadas; isso não comprova fatura finalizada.'
        : 'Consultas por recurso incompletas ou cobertura não comprovada para as assinaturas selecionadas.'
    }`;

    return UnitEconomicsReportSchema.parse({
      groupTagKey,
      month,
      currency: ledger.currency,
      ledgerQueriesComplete: options.ledgerQueriesComplete === true,
      entries,
      totalGroups: byKey.size,
      taggedMonthlyCost: taggedBilledCount > 0 ? taggedTotal : null,
      untaggedMonthlyCost: untaggedBilledCount > 0 ? untaggedMonthlyCost : null,
      untaggedResourceCount,
      missingCostResourceCount,
      conflictingTagResourceCount,
      conflictingTagBilledCost,
      unmatchedBilledResourceCount,
      unmatchedBilledCost,
      ledgerMonthlyCost,
      summary,
    });
  }

  /**
   * Picks the first candidate tag key that is actually used by at least one
   * resource, so the grouping key shown in the report always reflects a real
   * convention already in use in the tenant.
   */
  private resolveGroupTagKey(resources: Resource[]): string | undefined {
    for (const candidate of this.candidateTagKeys) {
      const used = resources.some((resource) => findTagValue(resource, [candidate]) !== undefined);
      if (used) {
        return candidate;
      }
    }
    return undefined;
  }
}
