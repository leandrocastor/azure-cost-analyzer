import type {
  AgingReport,
  FinOpsMaturityScore,
  ForgottenEnvironmentReport,
  GovernanceReport,
  MaturityDimension,
  WafScorecard,
} from '@/models';
import { FinOpsMaturityScoreSchema } from '@/models';

/**
 * Fixed, documented weights for each maturity dimension. They are declared
 * here (not tuned per run) so the same inputs always produce the same score,
 * and the formula can be explained to an executive audience without hand
 * waving. See README for the full rationale.
 */
const WEIGHTS = {
  wafOptimization: 0.35,
  ownerTagging: 0.25,
  environmentAndCostCenterTagging: 0.2,
  agingAndForgottenControl: 0.2,
} as const;

const clampScore = (value: number): number => Math.min(100, Math.max(0, value));

/**
 * Rolls up metrics already computed elsewhere in the report (WAF Cost
 * Optimization, tag governance, aging/ownerless and forgotten-environment
 * findings) into a single 0-100 maturity score with a letter grade, so an
 * executive can track FinOps maturity across runs with one number instead of
 * re-reading every section. Every dimension is a direct function of a metric
 * already validated against real data elsewhere in the pipeline — nothing new
 * is estimated here, this is only a documented weighted average.
 */
export class FinOpsMaturityScoreService {
  public build(input: {
    waf: WafScorecard;
    governance: GovernanceReport;
    aging: AgingReport;
    forgottenEnvironments: ForgottenEnvironmentReport;
    coverageComplete?: boolean;
  }): FinOpsMaturityScore {
    const { waf, governance, aging, forgottenEnvironments } = input;

    const ownerCoverage = governance.coverage.find((item) => item.tagKey === 'owner');
    const environmentCoverage = governance.coverage.find((item) => item.tagKey === 'environment');
    const costCenterCoverage = governance.coverage.find((item) => item.tagKey === 'costCenter');

    const hasResources = governance.resourcesInspected > 0 && input.coverageComplete === true;
    const ownerScore = hasResources && ownerCoverage ? clampScore((1 - ownerCoverage.missingPercent) * 100) : null;
    const envCostCenterScore =
      hasResources && environmentCoverage && costCenterCoverage
        ? clampScore((1 - (environmentCoverage.missingPercent + costCenterCoverage.missingPercent) / 2) * 100)
        : null;

    const riskyResourceCount = new Set(
      [...aging.resources, ...forgottenEnvironments.resources].map((resource) => resource.resourceId.toLowerCase()),
    ).size;
    const agingScore = hasResources && aging.resourcesWithConfirmedAge === governance.resourcesInspected
      ? clampScore((1 - riskyResourceCount / governance.resourcesInspected) * 100)
      : null;

    const wafScore = input.coverageComplete && waf.score !== null ? waf.score : null;
    const dimensions: MaturityDimension[] = [
      {
        name: 'Otimização de custos (WAF Cost Optimization)',
        score: wafScore === null ? null : Number(wafScore.toFixed(1)),
        weight: WEIGHTS.wafOptimization,
        evidence: wafScore !== null
          ? `Nota ${wafScore.toFixed(0)}/100 no scorecard WAF (grau ${waf.grade}).`
          : 'Cobertura parcial, controles WAF não avaliados ou mês completo indisponível; não há dados suficientes para avaliar esta dimensão.',
      },
      {
        name: 'Cobertura de tag de responsável (owner)',
        score: ownerScore === null ? null : Number(ownerScore.toFixed(1)),
        weight: WEIGHTS.ownerTagging,
        evidence: ownerScore !== null && ownerCoverage
          ? `${(ownerCoverage.missingPercent * 100).toFixed(0)}% dos recursos inspecionados não têm tag de responsável.`
          : 'Inventário ausente ou cobertura parcial para avaliar a tag de responsável.',
      },
      {
        name: 'Cobertura de tags de ambiente e centro de custo',
        score: envCostCenterScore === null ? null : Number(envCostCenterScore.toFixed(1)),
        weight: WEIGHTS.environmentAndCostCenterTagging,
        evidence:
          envCostCenterScore !== null && environmentCoverage && costCenterCoverage
            ? `${(environmentCoverage.missingPercent * 100).toFixed(0)}% sem tag de ambiente e ${(costCenterCoverage.missingPercent * 100).toFixed(0)}% sem tag de centro de custo.`
            : 'Inventário ausente ou cobertura parcial para avaliar ambiente/centro de custo.',
      },
      {
        name: 'Controle de recursos envelhecidos e ambientes esquecidos',
        score: agingScore === null ? null : Number(agingScore.toFixed(1)),
        weight: WEIGHTS.agingAndForgottenControl,
        evidence: agingScore === null
          ? 'Dados insuficientes para avaliar recursos envelhecidos e ambientes esquecidos.'
          : `${riskyResourceCount} de ${governance.resourcesInspected} recurso(s) inspecionados são envelhecidos e sem responsável ou ambientes não produtivos esquecidos, ambos com custo faturado confirmado.`,
      },
    ];

    const score = dimensions.every((dimension) => dimension.score !== null)
      ? clampScore(dimensions.reduce((sum, dimension) => sum + (dimension.score ?? 0) * dimension.weight, 0))
      : null;

    return FinOpsMaturityScoreSchema.parse({
      score: score === null ? null : Number(score.toFixed(1)),
      grade: score === null ? null : this.toGrade(score),
      dimensions,
      summary: score === null
        ? 'Maturidade não avaliada: faltam dados para uma ou mais dimensões. O inventário cobre somente os tipos inspecionados.'
        : `Maturidade FinOps calculada a partir de ${dimensions.length} dimensões no escopo dos tipos de recursos inspecionados; não representa necessariamente todo o ambiente.`,
    });
  }

  private toGrade(score: number): FinOpsMaturityScore['grade'] {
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
}
