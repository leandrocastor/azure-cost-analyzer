/**
 * Heuristic controls inspired by the Azure Well-Architected Framework Cost
 * Optimization pillar. This is not an official WAF assessment.
 *
 * @see https://learn.microsoft.com/azure/well-architected/cost-optimization/checklist
 */

import type { CostSummary, IdleResource, Recommendation, Resource, WafCheck, WafScorecard } from '@/models';
import { WafScorecardSchema } from '@/models';
import { DEFAULT_OWNER_TAG_KEYS } from '@/services/ownership';
import { DEFAULT_ENVIRONMENT_TAG_KEYS } from '@/services/environment-detector';

export type WafInput = {
  costs: CostSummary;
  idleResources: IdleResource[];
  recommendations: Recommendation[];
  /** Resources observed by the supported detectors, not a complete inventory. */
  resources: Resource[];
  /** Tag keys that identify an accountable owner, e.g. owner, cost-center. */
  ownerTagKeys?: string[] | undefined;
  subscriptionCount: number;
  detectorCoverageComplete?: boolean;
};

/** Percentage of total spend above which waste is considered material. */
const WASTE_TOLERANCE_PERCENT = 5;

const round = (value: number): number => Number(value.toFixed(2));

/** Formata numeros no padrao pt-BR usado no restante do relatorio. */
const num = (value: number, digits = 1): string =>
  value.toLocaleString('pt-BR', { minimumFractionDigits: digits, maximumFractionDigits: digits });

/** Formata valores monetarios usando a moeda retornada pelo Azure. */
const money = (value: number, currency: string): string => {
  try {
    return new Intl.NumberFormat('pt-BR', {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(value);
  } catch {
    return `${currency} ${num(value, 2)}`;
  }
};

const percent = (part: number, total: number): number => (total <= 0 ? 0 : (part / total) * 100);
const hasTag = (resource: Resource, keys: string[]): boolean =>
  Object.entries(resource.tags ?? {}).some(([key, value]) =>
    keys.includes(key.trim().toLowerCase()) && Boolean(value.trim()),
  );

/**
 * Evaluates the Cost Optimization pillar and produces a comparable score.
 */
export class WafScorecardService {
  public evaluate(input: WafInput): WafScorecard {
    let checks: WafCheck[] = [
      this.checkWasteRatio(input),
      this.checkOrphanedResources(input),
      this.checkOwnershipTagging(input),
      this.checkEnvironmentTagging(input),
      this.checkRightsizing(input),
      this.checkCostVisibility(input),
      this.checkSpendConcentration(input),
      this.checkActionability(input),
    ];

    if (input.detectorCoverageComplete !== true) {
      const affected = new Set([
        'waste-ratio',
        'orphaned-resources',
        'ownership-tagging',
        'environment-tagging',
        'rightsizing',
        'actionability',
      ]);
      checks = checks.map((check) => affected.has(check.id)
        ? {
            ...check,
            status: 'not-applicable' as const,
            score: 0,
            evidence: `Cobertura dos detectores incompleta ou desconhecida; controle não avaliado. Observação parcial: ${check.evidence}`,
            recommendation: 'Restaure a coleta dos detectores e revise o escopo antes de avaliar o controle.',
          }
        : check);
    }

    const applicable = checks.filter((check) => check.status !== 'not-applicable');
    const earned = applicable.reduce((sum, check) => sum + check.score, 0);
    const possible = applicable.reduce((sum, check) => sum + check.weight, 0);
    const score = possible > 0 && applicable.length === checks.length
      ? round(percent(earned, possible))
      : null;

    return WafScorecardSchema.parse({
      score,
      grade: score === null ? null : this.toGrade(score),
      summary: this.buildSummary(score, checks),
      checks,
      evaluatedAt: new Date().toISOString(),
    });
  }

  private toGrade(score: number): WafScorecard['grade'] {
    if (score >= 90) {
      return 'A';
    }
    if (score >= 75) {
      return 'B';
    }
    if (score >= 60) {
      return 'C';
    }
    if (score >= 40) {
      return 'D';
    }
    return 'E';
  }

  private buildSummary(score: number | null, checks: WafCheck[]): string {
    const failed = checks.filter((check) => check.status === 'fail').length;
    const partial = checks.filter((check) => check.status === 'partial').length;
    const passed = checks.filter((check) => check.status === 'pass').length;
    const unavailable = checks.filter((check) => check.status === 'not-applicable').length;
    const limitation = ` ${unavailable} controle(s) não avaliados; o inventário cobre somente os tipos inspecionados.`;

    if (score === null) {
      return `Nota não avaliada: faltam evidências para ${unavailable} controle(s). Os controles disponíveis não representam uma avaliação completa.${limitation}`;
    }
    if (failed === 0 && partial === 0) {
      return `Indicador heurístico Cost Optimization: ${score.toFixed(0)} de 100. Todos os ${passed} controles atenderam aos critérios usados nesta análise.${limitation}`;
    }

    return `Indicador heurístico Cost Optimization: ${score.toFixed(0)} de 100, com ${passed} controles atendidos, ${partial} parciais e ${failed} não atendidos segundo os critérios desta análise.${limitation}`;
  }

  /** CO:05 — spend must be continuously optimized, so idle waste stays marginal. */
  private checkWasteRatio(input: WafInput): WafCheck {
    const waste = input.idleResources.reduce((sum, item) => sum + item.estimatedMonthlySavings, 0);
    const total = input.costs.totalAmount;
    const ratio = percent(waste, total);
    const weight = 20;

    const [start, end] = input.costs.period.split('..');
    const startDate = new Date(`${start}T00:00:00Z`);
    const endDate = new Date(`${end}T00:00:00Z`);
    const month = start?.slice(0, 7);
    const lastDay = Number.isFinite(startDate.getTime())
      ? new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth() + 1, 0)).getUTCDate()
      : 0;
    const sameClosedMonth =
      Number.isFinite(endDate.getTime()) && start?.endsWith('-01') && end?.slice(0, 7) === month &&
      endDate.getUTCDate() === lastDay && month !== undefined &&
      month < new Date().toISOString().slice(0, 7);
    const billingIds = input.idleResources.flatMap((item) =>
      (item.resource.billingResourceIds ?? [item.resource.id]).map((id) => id.toLowerCase()),
    );
    const distinctBillingIds = new Set(billingIds).size === billingIds.length;
    const comparableEstimates = input.idleResources.every((item) =>
      item.evidence?.billed?.currency === input.costs.currency &&
      item.evidence.billed.latestMonth === month,
    );

    if (input.idleResources.length === 0 || total <= 0 || !sameClosedMonth || !distinctBillingIds || !comparableEstimates) {
      return this.buildCheck({
        id: 'waste-ratio',
        code: 'CO:05',
        title: 'Desperdício sob controle',
        status: 'not-applicable',
        evidence: 'Proporção não avaliada: são necessários custos de um único mês fechado e estimativas conciliadas na mesma moeda e competência, sem unidades de cobrança sobrepostas.',
        impact: 'high',
        recommendation: 'Consulte um mês completo e concilie as estimativas por unidade de cobrança antes de calcular a proporção.',
        score: 0,
        weight,
      });
    }

    const status = ratio <= WASTE_TOLERANCE_PERCENT ? 'pass' : ratio <= 15 ? 'partial' : 'fail';
    return this.buildCheck({
      id: 'waste-ratio',
      code: 'CO:05',
      title: 'Desperdício sob controle',
      status,
      evidence: `A economia mensal estimada representa ${num(ratio)}% do gasto observado no mês (${money(waste, input.costs.currency)} de ${money(total, input.costs.currency)}); não é economia confirmada.`,
      impact: 'high',
      recommendation:
        status === 'pass'
          ? 'Mantenha a revisão periódica de recursos ociosos.'
          : `Priorize a validação das oportunidades para reduzir a proporção estimada a até ${WASTE_TOLERANCE_PERCENT}% do gasto.`,
      score: status === 'pass' ? weight : status === 'partial' ? weight / 2 : 0,
      weight,
    });
  }

  /** CO:07 — resources with no purpose must be decommissioned. */
  private checkOrphanedResources(input: WafInput): WafCheck {
    const orphanTypes = ['disks', 'publicipaddresses', 'loadbalancers'];
    const orphans = input.idleResources.filter((item) =>
      orphanTypes.some((type) => item.resource.type.toLowerCase().includes(type)),
    );
    const weight = 15;
    const status = orphans.length === 0 ? 'pass' : orphans.length <= 3 ? 'partial' : 'fail';

    return this.buildCheck({
      id: 'orphaned-resources',
      code: 'CO:07',
      title: 'Recursos órfãos removidos',
      status,
      evidence:
        orphans.length === 0
          ? 'Nenhum possível disco, Public IP ou Load Balancer órfão foi observado nos detectores consultados.'
          : `${orphans.length} recurso(s) foram identificados como possíveis órfãos; confirme dependências e cobrança antes de agir.`,
      impact: 'medium',
      recommendation:
        orphans.length === 0
          ? 'Revise periodicamente os possíveis recursos desassociados antes de qualquer remoção.'
          : 'Valide uso, dependências, cobrança e aprovação antes de qualquer remediação.',
      score: status === 'pass' ? weight : status === 'partial' ? weight / 2 : 0,
      weight,
    });
  }

  /** CO:02 — spend must be attributable to an accountable owner. */
  private checkOwnershipTagging(input: WafInput): WafCheck {
    const keys = (input.ownerTagKeys ?? DEFAULT_OWNER_TAG_KEYS).map((key) => key.trim().toLowerCase());
    const weight = 15;

    if (input.resources.length === 0) {
      return this.buildCheck({
        id: 'ownership-tagging',
        code: 'CO:02',
        title: 'Gasto atribuível a um responsável',
        status: 'not-applicable',
        evidence: 'Nenhum recurso foi inventariado, portanto a cobertura de tags não pôde ser avaliada.',
        impact: 'high',
        recommendation: 'Execute a detecção de recursos para avaliar a cobertura de tags de responsável.',
        score: 0,
        weight,
      });
    }

    const tagged = input.resources.filter((resource) => hasTag(resource, keys));
    const coverage = percent(tagged.length, input.resources.length);
    const status = coverage >= 90 ? 'pass' : coverage >= 50 ? 'partial' : 'fail';

    return this.buildCheck({
      id: 'ownership-tagging',
      code: 'CO:02',
      title: 'Gasto atribuível a um responsável',
      status,
      evidence: `${num(coverage, 0)}% dos recursos observados pelos detectores possuem tag de responsável não vazia (${tagged.length} de ${input.resources.length}); não representa todo o ambiente.`,
      impact: 'high',
      recommendation:
        status === 'pass'
          ? 'Mantenha a tag de responsável obrigatória via Azure Policy.'
          : 'Torne a tag de responsável obrigatória via Azure Policy: sem ela, o custo não tem dono e a otimização não avança.',
      score: round((coverage / 100) * weight),
      weight,
    });
  }

  /** CO:04 — environments must be distinguishable so non-production can be optimized. */
  private checkEnvironmentTagging(input: WafInput): WafCheck {
    const weight = 10;
    const envKeys = DEFAULT_ENVIRONMENT_TAG_KEYS.map((key) => key.trim().toLowerCase());

    if (input.resources.length === 0) {
      return this.buildCheck({
        id: 'environment-tagging',
        code: 'CO:04',
        title: 'Ambientes identificados por tag',
        status: 'not-applicable',
        evidence: 'Nenhum recurso foi inventariado, portanto a identificação de ambiente não pôde ser avaliada.',
        impact: 'medium',
        recommendation: 'Execute a detecção de recursos para avaliar a identificação de ambientes.',
        score: 0,
        weight,
      });
    }

    const tagged = input.resources.filter((resource) => hasTag(resource, envKeys));
    const coverage = percent(tagged.length, input.resources.length);
    const status = coverage >= 80 ? 'pass' : coverage >= 40 ? 'partial' : 'fail';

    return this.buildCheck({
      id: 'environment-tagging',
      code: 'CO:04',
      title: 'Ambientes identificados por tag',
      status,
      evidence: `${num(coverage, 0)}% dos recursos observados pelos detectores identificam o ambiente por tag não vazia (${tagged.length} de ${input.resources.length}); não representa todo o ambiente.`,
      impact: 'medium',
      recommendation:
        status === 'pass'
          ? 'Mantenha a padronização de tags de ambiente.'
          : 'Padronize a tag de ambiente: sem ela não é possível desligar recursos de desenvolvimento fora do horário comercial.',
      score: round((coverage / 100) * weight),
      weight,
    });
  }

  /** CO:06 — provisioned capacity must match observed demand. */
  private checkRightsizing(input: WafInput): WafCheck {
    const weight = 15;
    const underused = input.idleResources.filter((item) => item.metrics.length > 0);
    if (underused.length === 0) {
      return this.buildCheck({
        id: 'rightsizing', code: 'CO:06', title: 'Capacidade dimensionada pela demanda',
        status: 'not-applicable',
        evidence: 'Nenhum candidato com telemetria foi encontrado; isso não comprova cobertura de métricas ou dimensionamento adequado.',
        impact: 'high',
        recommendation: 'Verifique cobertura e suficiência das métricas antes de avaliar o dimensionamento.',
        score: 0, weight,
      });
    }
    const status = underused.length <= 3 ? 'partial' : 'fail';

    return this.buildCheck({
      id: 'rightsizing',
      code: 'CO:06',
      title: 'Capacidade dimensionada pela demanda',
      status,
      evidence: `${underused.length} recurso(s) são candidatos com telemetria de baixa atividade; isso não comprova excesso de capacidade.`,
      impact: 'high',
      recommendation:
        'Valide a telemetria, dependências, capacidade necessária e impacto antes de redimensionar ou desligar.',
      score: status === 'partial' ? weight / 2 : 0,
      weight,
    });
  }

  /** CO:01 — the team must be able to see what it spends. */
  private checkCostVisibility(input: WafInput): WafCheck {
    const weight = 10;
    const hasCosts = input.costs.totalAmount > 0;
    if (!hasCosts) {
      return this.buildCheck({
        id: 'cost-visibility', code: 'CO:01', title: 'Visibilidade de custo por serviço',
        status: 'not-applicable',
        evidence: 'Total zero ou indisponível não permite avaliar a visibilidade de custo por serviço.',
        impact: 'high',
        recommendation: 'Confirme o período e a disponibilidade dos dados de custo.',
        score: 0, weight,
      });
    }
    const hasBreakdown = Object.keys(input.costs.byService).length > 1;
    const status = hasBreakdown ? 'pass' : 'partial';

    return this.buildCheck({
      id: 'cost-visibility',
      code: 'CO:01',
      title: 'Visibilidade de custo por serviço',
      status,
      evidence: `Custos disponíveis e detalhados em ${Object.keys(input.costs.byService).length} serviço(s).`,
      impact: 'high',
      recommendation: 'Mantenha a exportação periódica do relatório para acompanhar a evolução.',
      score: status === 'pass' ? weight : weight / 2,
      weight,
    });
  }

  /** CO:03 — concentrated spend deserves dedicated attention. */
  private checkSpendConcentration(input: WafInput): WafCheck {
    const weight = 5;
    const services = Object.entries(input.costs.byService).sort(([, left], [, right]) => right - left);
    const top = services[0];

    if (!top || input.costs.totalAmount <= 0) {
      return this.buildCheck({
        id: 'spend-concentration',
        code: 'CO:03',
        title: 'Concentração de gasto conhecida',
        status: 'not-applicable',
        evidence: 'Sem dados de custo suficientes para avaliar a concentração de gasto.',
        impact: 'low',
        recommendation: 'Garanta acesso aos dados de custo para identificar os serviços mais representativos.',
        score: 0,
        weight,
      });
    }

    const share = percent(top[1], input.costs.totalAmount);
    const status = share < 60 ? 'pass' : 'partial';

    return this.buildCheck({
      id: 'spend-concentration',
      code: 'CO:03',
      title: 'Concentração de gasto conhecida',
      status,
      evidence: `O serviço ${top[0]} concentra ${num(share, 0)}% do gasto do período.`,
      impact: 'low',
      recommendation:
        status === 'pass'
          ? 'Gasto distribuído entre serviços; mantenha o acompanhamento.'
          : `Priorize a otimização de ${top[0]}: qualquer ganho percentual nele tem impacto desproporcional no total.`,
      score: status === 'pass' ? weight : weight / 2,
      weight,
    });
  }

  /** CO:05 — findings must translate into actionable, prioritized work. */
  private checkActionability(input: WafInput): WafCheck {
    const weight = 10;
    if (input.recommendations.length === 0) {
      return this.buildCheck({
        id: 'actionability', code: 'CO:05', title: 'Otimizações priorizadas e acionáveis',
        status: 'not-applicable',
        evidence: 'Nenhuma recomendação observada; isso não comprova que todas as oportunidades foram identificadas.',
        impact: 'medium',
        recommendation: 'Revise a cobertura e a fila de gasto antes de concluir que não há oportunidades.',
        score: 0, weight,
      });
    }
    const lowRisk = input.recommendations.filter((item) => item.risk === 'low');
    const status = lowRisk.length > 0 ? 'partial' : 'fail';

    return this.buildCheck({
      id: 'actionability',
      code: 'CO:05',
      title: 'Otimizações priorizadas e acionáveis',
      status,
      evidence: `${input.recommendations.length} recomendação(ões) pendentes, das quais ${lowRisk.length} são classificadas como de baixo risco.`,
      impact: 'medium',
      recommendation: 'Priorize a validação de dependências, impacto e cobrança antes de aprovar uma ação.',
      score: status === 'partial' ? weight / 2 : 0,
      weight,
    });
  }

  private buildCheck(check: WafCheck): WafCheck {
    return check;
  }
}
