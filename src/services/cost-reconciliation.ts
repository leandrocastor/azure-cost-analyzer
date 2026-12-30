import type { BilledCost, IdleResource } from '@/models';
import type { ResourceCostLedger } from '@/services/cost-analyzer';
import { createLogger } from '@/utils/logger';

/**
 * Cost below which a month is treated as "not billed". Cost Management emits
 * residual fractions of a cent for metered resources that were only briefly active,
 * and reporting those as real spend would reintroduce the noise this check removes.
 */
const BILLING_NOISE_THRESHOLD = 0.01;

const formatMonthLabel = (month: string): string => {
  const [year, monthNumber] = month.split('-');
  const names = [
    'janeiro',
    'fevereiro',
    'março',
    'abril',
    'maio',
    'junho',
    'julho',
    'agosto',
    'setembro',
    'outubro',
    'novembro',
    'dezembro',
  ];
  const index = Number(monthNumber) - 1;
  const name = names[index];
  return name && year ? `${name} de ${year}` : month;
};

const money = (value: number, currency: string): string => {
  try {
    return new Intl.NumberFormat('pt-BR', {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(value);
  } catch {
    return `${currency} ${value.toFixed(2)}`;
  }
};

/**
 * The outcome of comparing one finding against the invoice.
 *
 * - `billed`: the resource is currently generating cost, so the saving is real.
 * - `stopped`: it was billed earlier in the period but no longer is. The finding stays
 *    visible, because the executive audience needs to know a cost ended, but it no
 *    longer claims a forward-looking saving.
 * - `never-billed`: no charge was ever observed, as happens with an App Service on the
 *    F1 Free tier. There is nothing to save and the finding is dropped.
 * - `unknown`: the resource is absent from the cost data for a reason other than being
 *    free, so the estimate is kept as-is and flagged as unverified.
 */
export type ReconciliationOutcome = 'billed' | 'stopped' | 'never-billed' | 'unknown';

export type ReconciliationResult = {
  /** Findings that survived the reconciliation, with savings and evidence adjusted. */
  idleResources: IdleResource[];
  /** Findings dropped because the resource never generated cost. */
  discarded: { resourceId: string; name: string; reason: string }[];
  /** Findings whose billing already ended during the analyzed period. */
  stopped: { resourceId: string; name: string; lastMonthWithCost?: string }[];
};

/**
 * Reconciles idle findings against what Azure actually billed.
 *
 * Idle detection reasons about utilization and list prices, which is a projection of
 * what a resource *would* cost. Cost Management knows what it *did* cost. When the two
 * disagree, the invoice wins: claiming a saving on a resource billed at zero is the
 * fastest way to lose the trust of a finance audience.
 */
export class CostReconciliationService {
  private readonly logger = createLogger({ service: 'cost-reconciliation' });

  public reconcile(idleResources: IdleResource[], ledger: ResourceCostLedger): ReconciliationResult {
    const latestMonth = ledger.completeMonths?.at(-1);
    if (!latestMonth) {
      return {
        idleResources: idleResources.map((idle) => this.markUnverified(
          idle, 'Nenhum mês completo foi consultado; a economia permanece uma projeção não confirmada.',
        )),
        discarded: [],
        stopped: [],
      };
    }

    const kept: IdleResource[] = [];
    const discarded: ReconciliationResult['discarded'] = [];
    const stopped: ReconciliationResult['stopped'] = [];

    for (const idle of idleResources) {
      const billingIds = [...new Set(
        (idle.resource.billingResourceIds ?? [idle.resource.id]).map((id) => id.toLowerCase()),
      )];
      const billingMonths = billingIds.map((id) => ledger.resources[id]);
      const monthly: Record<string, number> | undefined =
        billingMonths.length > 0 && billingMonths.every((months) => months !== undefined)
          ? Object.fromEntries(ledger.months
            .filter((month) => billingMonths.every((months) => months?.[month] !== undefined))
            .map((month) => [
              month, billingMonths.reduce((sum, months) => sum + months![month]!, 0),
            ]))
          : undefined;

      if (!monthly) {
        kept.push(this.markUnverified(idle));
        continue;
      }

      const observedNonNegativeMonths = Object.keys(monthly).filter((month) =>
        ledger.completeMonths?.includes(month) &&
        billingMonths.every((months) => months![month]! >= 0),
      );
      if (!observedNonNegativeMonths.includes(latestMonth)) {
        kept.push(this.markUnverified(
          idle,
          'Faltam custos observados não negativos para todas as unidades de cobrança no último mês completo.',
        ));
        continue;
      }

      const billed = this.buildBilledCost(
        monthly,
        ledger.currency,
        latestMonth,
        ledger.coveredMonths ?? ledger.months,
        observedNonNegativeMonths,
      );
      const outcome = this.classify(billed);

      if (outcome !== 'billed') {
        kept.push(this.markUnverified(
          idle,
          'Nenhuma cobrança foi observada no último mês completo; isso não comprova que a cobrança atual cessou ou que o recurso é gratuito.',
        ));
        continue;
      }

      kept.push(this.markBilled(idle, billed));
    }

    this.logger.info('Reconciled findings against billed cost', {
      analyzed: idleResources.length,
      kept: kept.length,
      discarded: discarded.length,
      stopped: stopped.length,
    });

    return { idleResources: kept, discarded, stopped };
  }

  private buildBilledCost(
    monthly: Record<string, number>,
    currency: string,
    latestMonth: string,
    coveredMonths: string[],
    observedNonNegativeMonths: string[],
  ): BilledCost {
    const observedTotal = Object.values(monthly).reduce((total, value) => total + value, 0);
    const monthsWithCost = Object.entries(monthly)
      .filter(([, value]) => value >= BILLING_NOISE_THRESHOLD)
      .map(([month]) => month)
      .sort();

    const lastMonthWithCost = monthsWithCost.at(-1);
    const latestMonthCost = monthly[latestMonth] ?? 0;

    return {
      observedTotal: Math.max(observedTotal, 0),
      currency,
      monthly,
      observedNonNegativeMonths,
      ...(lastMonthWithCost ? { lastMonthWithCost } : {}),
      latestMonth,
      billingStopped: monthsWithCost.length > 0 && latestMonthCost < BILLING_NOISE_THRESHOLD,
      coveredMonths,
    };
  }

  private classify(billed: BilledCost): ReconciliationOutcome {
    if (!billed.lastMonthWithCost) {
      return 'never-billed';
    }

    return billed.billingStopped ? 'stopped' : 'billed';
  }

  /**
   * Caps the estimate at the latest fully queried historical month. This does not
   * prove the current charge or that the projected saving can actually be captured.
   */
  private markBilled(idle: IdleResource, billed: BilledCost): IdleResource {
    const observedMonthly = billed.monthly[billed.latestMonth] ?? 0;
    const capped = Math.min(idle.estimatedMonthlySavings, observedMonthly);
    const wasCapped = capped < idle.estimatedMonthlySavings;

    const evidence = idle.evidence
      ? {
          ...idle.evidence,
          billed,
          caveat: [
            idle.evidence.caveat,
            'O custo do último mês completo é histórico e pode sofrer ajustes; a economia futura não está confirmada.',
          ].filter(Boolean).join(' '),
          metrics: [
            ...idle.evidence.metrics,
            {
              label: `Custo faturado em ${formatMonthLabel(billed.latestMonth)}`,
              value: Number(observedMonthly.toFixed(2)),
              unit: billed.currency,
            },
          ],
          ...(wasCapped
            ? {
                savingsBasis: 'observed-cost' as const,
                savingsBasisDetail: `Economia limitada ao custo realmente faturado em ${formatMonthLabel(billed.latestMonth)} (${money(observedMonthly, billed.currency)}), abaixo da estimativa por preço de lista.`,
              }
            : {}),
        }
      : undefined;

    return {
      ...idle,
      estimatedMonthlySavings: Number(capped.toFixed(2)),
      ...(evidence ? { evidence } : {}),
    };
  }

  /**
   * The resource has no rows in the cost data. That is not proof it is free: charges can
   * be absent because the resource is billed at another scope, or because usage has not
   * been emitted yet. The estimate is kept, but explicitly flagged as unverified so it is
   * never mistaken for a reconciled number.
   */
  private markUnverified(idle: IdleResource, caveat?: string): IdleResource {
    if (!idle.evidence) {
      return idle;
    }

    return {
      ...idle,
      evidence: {
        ...idle.evidence,
        confidence: idle.evidence.confidence === 'high' ? 'medium' : idle.evidence.confidence,
        caveat: [
          idle.evidence.caveat,
          caveat ?? 'Não foi possível localizar cobranças deste recurso no Cost Management, então a economia é uma projeção não confirmada pela fatura.',
        ].filter(Boolean).join(' '),
      },
    };
  }
}
