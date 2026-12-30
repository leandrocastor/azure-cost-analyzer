import { z } from 'zod';

const tagsSchema = z.record(z.string(), z.string()).default({});
const nonNegativeNumber = z.number().finite().min(0);
// Aggregated cost buckets can end up negative when credits or refunds outweigh the
// charges in the period, so totals must not be constrained to non-negative values.
const costAmount = z.number().finite();

export const CostEntrySchema = z.object({
  date: z.string().min(1),
  // Azure reports credits and refunds as negative charges; discarding them would
  // overstate the total, so the entry level accepts any finite amount.
  amount: z.number().finite(),
  currency: z.string().min(1),
  service: z.string().min(1),
  resourceGroup: z.string().min(1),
  location: z.string().min(1),
  tags: tagsSchema,
});

export const CostSummarySchema = z.object({
  period: z.string().min(1),
  totalAmount: costAmount,
  currency: z.string().min(1),
  byService: z.record(z.string(), costAmount),
  byResourceGroup: z.record(z.string(), costAmount),
  byLocation: z.record(z.string(), costAmount),
});

export const CostTrendSchema = z.object({
  period: z.string().min(1),
  amount: costAmount,
  percentChange: z.number().finite(),
});

export const CostAnomalyRootCauseSchema = z.object({
  dimension: z.enum(['service', 'resourceGroup']),
  key: z.string().min(1),
  amountOnAnomalyDate: costAmount,
  averageAmount: costAmount,
  deltaAmount: costAmount,
  shareOfTotalDelta: z.number().min(0).max(1),
});

export const CostAnomalySchema = z.object({
  date: z.string().min(1),
  amount: costAmount,
  expectedAmount: costAmount,
  deviation: z.number().finite().nullable(),
  severity: z.enum(['low', 'medium', 'high']),
  // Root cause is derived from the same period breakdown already fetched for
  // the anomalous date, never a separate estimate, so it can be missing when
  // that breakdown is unavailable — never invented to fill the gap.
  rootCauses: z.array(CostAnomalyRootCauseSchema).default([]),
});

export const CostForecastSchema = z.object({
  period: z.string().min(1),
  forecastAmount: nonNegativeNumber,
  confidence: z.number().min(0).max(1).nullable(),
  trend: z.enum(['up', 'down', 'flat']),
});

export const ResourceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  type: z.string().min(1),
  resourceGroup: z.string().min(1),
  location: z.string().min(1),
  sku: z.string().min(1),
  tags: tagsSchema,
  status: z.string().min(1),
  /** ARM IDs of the actual billing units, when explicitly returned by Azure. */
  billingResourceIds: z.array(z.string().min(1)).min(1).optional(),
});

export const ResourceMetricSchema = z.object({
  resourceId: z.string().min(1),
  metricName: z.string().min(1),
  value: z.number().finite(),
  unit: z.string().min(1),
  timestamp: z.string().min(1),
});

/**
 * How a savings figure was obtained. Presenting this alongside the amount is what
 * separates an auditable estimate from a guess: "retail-price" means the real Azure
 * list price for that SKU and region, while "heuristic" is a conservative fallback
 * used when the price could not be resolved.
 */
export const SavingsBasisSchema = z.enum(['retail-price', 'observed-cost', 'heuristic']);

/**
 * Confidence in a finding, derived from how much evidence backs it.
 */
export const ConfidenceSchema = z.enum(['high', 'medium', 'low']);

/**
 * A single observation supporting a finding, expressed so a reader can verify it:
 * the measured value, the threshold it was compared against, and the comparison.
 */
export const EvidenceMetricSchema = z.object({
  label: z.string().min(1),
  value: z.number().finite(),
  unit: z.string().min(1),
  threshold: z.number().finite().optional(),
  comparison: z.enum(['below', 'above', 'equals']).optional(),
});

/**
 * The audit trail behind a finding. Without it, "this VM is idle" is an opinion the
 * application team can dismiss; with it, the claim carries the measurements, the
 * observation window and the basis of the savings figure.
 */
/**
 * What the resource actually cost according to Cost Management, month by month.
 *
 * A savings estimate derived from list prices is a projection; this is the invoice.
 * Without it the report can claim savings on a resource that is billed at zero, such
 * as an App Service on the F1 Free tier, which destroys its credibility with finance.
 */
export const BilledCostSchema = z.object({
  /** Total actually billed for the resource across the analyzed period. */
  observedTotal: costAmount,
  currency: z.string().min(1),
  /** Cost per calendar month, keyed as YYYY-MM. */
  monthly: z.record(z.string(), costAmount),
  /** Fully queried closed months with an observed nonnegative cost for every billing unit. */
  observedNonNegativeMonths: z.array(z.string().regex(/^\d{4}-\d{2}$/)).optional(),
  /** Most recent month, as YYYY-MM, in which the resource was billed above zero. */
  lastMonthWithCost: z.string().optional(),
  /** Latest complete month covered by the cost query, as YYYY-MM. */
  latestMonth: z.string().min(1),
  /** True when the resource was billed earlier in the period but no longer is. */
  billingStopped: z.boolean(),
  /** Months covered by the query, including months with no charge for this resource. */
  coveredMonths: z.array(z.string().regex(/^\d{4}-\d{2}$/)).optional(),
});

export const EvidenceSchema = z.object({
  observationWindowDays: z.number().int().min(0),
  dataPoints: z.number().int().min(0),
  metrics: z.array(EvidenceMetricSchema).default([]),
  savingsBasis: SavingsBasisSchema,
  savingsBasisDetail: z.string().min(1),
  confidence: ConfidenceSchema,
  /** Why the confidence is not high, when applicable. */
  caveat: z.string().optional(),
  /** Reconciliation against the actual invoice, when cost data could be retrieved. */
  billed: BilledCostSchema.optional(),
});

export const IdleResourceSchema = z.object({
  resource: ResourceSchema,
  reason: z.string().min(1),
  idleScore: z.number().min(0).max(100),
  estimatedMonthlySavings: nonNegativeNumber,
  metrics: z.array(ResourceMetricSchema),
  evidence: EvidenceSchema.optional(),
});

export const ActionTypeSchema = z.enum([
  'DELETE',
  'DOWNSIZE',
  'CHANGE_SKU',
  'SCHEDULE',
  'MIGRATE',
  'CLEANUP',
]);

/**
 * The documented reason an action reduces cost for a given service.
 *
 * Azure billing models differ in ways that invalidate otherwise sensible advice: a
 * stopped VM stops compute charges, whereas a stopped App Service keeps billing
 * because its plan continues to reserve the VM instances. Every action must be able
 * to point at the documentation that backs it.
 */
export const BillingRationaleSchema = z.object({
  /** How the service is billed, in one sentence. */
  billingModel: z.string().min(1),
  /** Why the recommended action changes that bill. */
  whySaves: z.string().min(1),
  /** Official Microsoft Learn URL supporting the statement. */
  documentationUrl: z.string().url(),
  /** Actions explicitly ruled out for this service, and why. */
  notApplicable: z.string().optional(),
});

export const RecommendationSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  resourceId: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  monthlySavings: nonNegativeNumber,
  annualSavings: nonNegativeNumber,
  risk: z.enum(['low', 'medium', 'high']),
  effort: z.enum(['low', 'medium', 'high']),
  roi: z.number().finite(),
  actionType: ActionTypeSchema,
  status: z.enum(['new', 'planned', 'in-progress', 'completed', 'dismissed']),
  evidence: EvidenceSchema.optional(),
  /**
   * Why this action actually reduces the bill for this service, plus the official
   * documentation that states it. A suggestion that sounds reasonable but does not
   * hold for the service billing model, such as scheduling an App Service shutdown,
   * costs more credibility than the money it claims to save.
   */
  billingRationale: BillingRationaleSchema.optional(),
});

export const CashCaptureItemSchema = z.object({
  recommendationId: z.string().min(1),
  resourceId: z.string().min(1),
  resourceName: z.string().min(1),
  currency: z.string().min(1),
  billingResourceIds: z.array(z.string()),
  estimatedMonthlySavings: nonNegativeNumber,
  conditionalMonthlySavings: nonNegativeNumber,
  status: z.enum(['conditional', 'overlap', 'unquantified', 'historical']),
  overlapsWith: z.array(z.string()),
  blockers: z.array(z.string()),
  captureConditions: z.array(z.string()),
  verificationCriteria: z.array(z.string()),
});

export const CashCapturePlanSchema = z.object({
  baselineMonth: z.string().optional(),
  items: z.array(CashCaptureItemSchema),
  grossEstimateByCurrency: z.record(z.string(), nonNegativeNumber),
  conditionalEstimateByCurrency: z.record(z.string(), nonNegativeNumber),
  overlapExcludedByCurrency: z.record(z.string(), nonNegativeNumber),
  limitations: z.array(z.string()),
});

/**
 * A single executable step of a remediation plan (pre-check, apply or rollback).
 */
export const RemediationStepSchema = z.object({
  description: z.string().min(1),
  command: z.string().min(1),
});

/**
 * A ready-to-run remediation plan attached to a recommendation. It turns
 * "you should downsize this VM" into the exact commands and IaC snippets an
 * operator can execute, validate and roll back.
 */
export const RemediationPlanSchema = z.object({
  recommendationId: z.string().min(1),
  resourceId: z.string().min(1),
  resourceName: z.string().min(1),
  resourceGroup: z.string().min(1),
  subscriptionId: z.string().min(1),
  actionType: ActionTypeSchema,
  risk: z.enum(['low', 'medium', 'high']),
  summary: z.string().min(1),
  monthlySavings: nonNegativeNumber,
  requiresDowntime: z.boolean(),
  preChecks: z.array(RemediationStepSchema),
  apply: z.array(RemediationStepSchema),
  rollback: z.array(RemediationStepSchema),
  iac: z.object({
    terraform: z.string(),
    bicep: z.string(),
  }),
  // The three fields below turn a script into an auditable playbook: what
  // breaks if this goes wrong, how to know it worked, and when an operator
  // should refuse to run it even though the recommendation exists.
  impactAnalysis: z.string().min(1),
  successCriteria: z.string().min(1),
  whenNotToRun: z.string().min(1),
});

/**
 * Aggregated waste attributed to a single owner (team, cost center or person).
 */
export const OwnerWasteSchema = z.object({
  owner: z.string().min(1),
  attribution: z.enum(['tag', 'resource-group', 'unassigned']),
  attributionKey: z.string(),
  resourceCount: z.number().int().min(0),
  monthlyWaste: nonNegativeNumber,
  annualWaste: nonNegativeNumber,
  shareOfTotal: z.number().min(0).max(1),
  topResources: z.array(
    z.object({
      name: z.string().min(1),
      type: z.string().min(1),
      resourceGroup: z.string().min(1),
      monthlySavings: nonNegativeNumber,
    }),
  ),
});

/**
 * Showback/chargeback view: waste broken down by owner plus coverage metrics
 * that reveal how much of the estate is missing ownership tags.
 */
export const OwnershipReportSchema = z.object({
  owners: z.array(OwnerWasteSchema),
  totalMonthlyWaste: nonNegativeNumber,
  totalAnnualWaste: nonNegativeNumber,
  taggedResourceCount: z.number().int().min(0),
  untaggedResourceCount: z.number().int().min(0),
  tagCoverage: z.number().min(0).max(1),
  inspectedTagKeys: z.array(z.string()),
});

export const ComparisonScopeSchema = z.object({
  subscriptionIds: z.array(z.string().trim().min(1)).min(1),
  costQueriesComplete: z.boolean(),
  detectorCoverageComplete: z.boolean(),
});

/**
 * Difference of a single bucket (service, resource group, ...) between two runs.
 */
export const CostDeltaSchema = z.object({
  key: z.string().min(1),
  previous: z.number().finite(),
  current: z.number().finite(),
  delta: z.number().finite(),
  percentChange: z.number().finite().nullable(),
});

/**
 * Comparison between the current run and a previously generated report.
 */
export const CostDiffSchema = z.object({
  previousGeneratedAt: z.string().min(1),
  previousPeriod: z.string().min(1),
  currentPeriod: z.string().min(1),
  totalPrevious: z.number().finite(),
  totalCurrent: z.number().finite(),
  totalDelta: z.number().finite(),
  totalPercentChange: z.number().finite().nullable(),
  currency: z.string().min(1),
  byService: z.array(CostDeltaSchema),
  byResourceGroup: z.array(CostDeltaSchema),
  idleCountPrevious: z.number().int().min(0),
  idleCountCurrent: z.number().int().min(0),
  newIdleResources: z.array(z.string()),
  resolvedIdleResources: z.array(z.string()),
});

/**
 * Executive-level narrative rendered at the top of the report.
 */
export const ExecutiveSummarySchema = z.object({
  headline: z.string().min(1),
  paragraphs: z.array(z.string().min(1)),
  highlights: z.array(
    z.object({
      label: z.string().min(1),
      value: z.string().min(1),
      tone: z.enum(['positive', 'negative', 'neutral']),
    }),
  ),
  topActions: z.array(z.string()),
  generatedBy: z.enum(['heuristic', 'azure-openai']),
});

/**
 * A single automated assessment of the Well-Architected Framework's Cost
 * Optimization pillar. The WAF review is normally a manual questionnaire answered
 * from memory; answering it from collected evidence turns a subjective exercise
 * into an auditable artifact.
 */
export const WafCheckSchema = z.object({
  id: z.string().min(1),
  /** WAF recommendation code, e.g. CO:05. */
  code: z.string().min(1),
  title: z.string().min(1),
  status: z.enum(['pass', 'fail', 'partial', 'not-applicable']),
  /** What was observed in the tenant to reach this verdict. */
  evidence: z.string().min(1),
  impact: z.enum(['low', 'medium', 'high']),
  recommendation: z.string().min(1),
  /** Points earned out of the check's weight. */
  score: z.number().min(0),
  weight: z.number().min(0),
});

export const WafScorecardSchema = z.object({
  /** Overall score from 0 to 100 for the Cost Optimization pillar. */
  score: z.number().min(0).max(100).nullable(),
  grade: z.enum(['A', 'B', 'C', 'D', 'E']).nullable(),
  summary: z.string().min(1),
  checks: z.array(WafCheckSchema),
  evaluatedAt: z.string().min(1),
});

/**
 * A recommendation that was already reported previously and remains open. Tracking
 * it converts advice into accumulated debt, which is a far stronger argument than
 * repeating the same suggestion every month.
 */
export const StaleRecommendationSchema = z.object({
  resourceId: z.string().min(1),
  resourceName: z.string().min(1),
  title: z.string().min(1),
  monthlySavings: nonNegativeNumber,
  firstSeenAt: z.string().min(1),
  daysOpen: z.number().int().min(0),
  /** Retrospective estimate, not a measured loss. */
  wastedSoFar: nonNegativeNumber,
});

export const InactionCostSchema = z.object({
  comparedTo: z.string().min(1),
  daysBetween: z.number().int().min(0),
  stale: z.array(StaleRecommendationSchema),
  resolved: z.number().int().min(0).nullable(),
  notObserved: z.number().int().min(0).default(0),
  totalWasted: nonNegativeNumber,
  projectedAnnualWaste: nonNegativeNumber,
  summary: z.string().min(1),
});

export const SavingsRealizationItemSchema = z.object({
  resourceId: z.string().min(1),
  resourceName: z.string().min(1),
  finding: z.string().min(1),
  status: z.enum([
    'verified_reduction',
    'no_reduction',
    'no_baseline_spend',
    'awaiting_period',
    'baseline_unavailable',
    'current_cost_unavailable',
    'currency_mismatch',
    'overlapping_billing_unit',
  ]),
  baselineMonth: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  currentMonth: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  baselineCost: costAmount.optional(),
  currentCost: costAmount.optional(),
  monthlyReduction: nonNegativeNumber,
  currency: z.string().min(1),
  explanation: z.string().min(1),
});

export const SavingsRealizationSchema = z.object({
  comparedTo: z.string().min(1),
  items: z.array(SavingsRealizationItemSchema),
  verifiedMonthlyReductionByCurrency: z.record(z.string(), nonNegativeNumber),
  verifiedCount: z.number().int().min(0),
  unmeasuredCount: z.number().int().min(0),
  summary: z.string().min(1),
});

/**
 * How ready a recommendation is to be executed, so an operator can triage a long
 * list of findings instead of treating every one as equally actionable.
 *
 * - `EXECUTAVEL_AGORA`: strong evidence and low technical risk; contracts,
 *   dependencies and approval still require validation before remediation.
 * - `VALIDAR_ANTES`: the saving is real or likely, but risk, effort or partial
 *   confidence warrant a manual check before acting.
 * - `SOMENTE_HISTORICO`: the cost this finding once represented has already
 *   stopped; kept visible for the record, but there is nothing left to execute.
 * - `INVESTIGAR`: evidence is too weak (low confidence or a heuristic price) to
 *   act on directly; needs more data before it becomes a recommendation.
 */
export const DecisionCategorySchema = z.enum([
  'EXECUTAVEL_AGORA',
  'VALIDAR_ANTES',
  'SOMENTE_HISTORICO',
  'INVESTIGAR',
]);

/** How trustworthy the savings figure itself is, independent of execution readiness. */
export const SavingsStatusSchema = z.enum(['confirmada', 'provavel', 'nao-confirmada']);

export const DecisionSchema = z.object({
  recommendationId: z.string().min(1),
  resourceId: z.string().min(1),
  resourceName: z.string().min(1),
  category: DecisionCategorySchema,
  savingsStatus: SavingsStatusSchema,
  monthlySavings: nonNegativeNumber,
  reasoning: z.string().min(1),
});

export const DecisionEngineReportSchema = z.object({
  decisions: z.array(DecisionSchema),
  confirmedMonthlySavings: nonNegativeNumber,
  probableMonthlySavings: nonNegativeNumber,
  unconfirmedMonthlySavings: nonNegativeNumber,
  executableNowCount: z.number().int().min(0),
  summary: z.string().min(1),
});

/**
 * A resource confirmed old (via Azure Resource Graph creation time, never
 * estimated) that still generates real billed cost and carries no ownership
 * tag. This is the governance blind spot native Azure tooling leaves open:
 * Cost Management and Advisor show spend and idleness, not "who forgot this
 * exists and who do I ask before touching it".
 */
export const AgingResourceSchema = z.object({
  resourceId: z.string().min(1),
  resourceName: z.string().min(1),
  resourceType: z.string().min(1),
  resourceGroup: z.string().min(1),
  createdAt: z.string().min(1),
  ageDays: z.number().int().min(0),
  monthlyCost: nonNegativeNumber,
  currency: z.string().min(1),
  isIdle: z.boolean(),
});

export const AgingReportSchema = z.object({
  resources: z.array(AgingResourceSchema),
  totalMonthlyCostAtRisk: nonNegativeNumber,
  oldestResourceAgeDays: z.number().int().min(0),
  resourcesInspected: z.number().int().min(0),
  resourcesWithConfirmedAge: z.number().int().min(0),
  summary: z.string().min(1),
});

/**
 * A non-production resource (by name or environment tag) that is still
 * confirmed-old and still billing real cost — the classic "forgotten test
 * environment" that nobody remembered to tear down.
 */
export const ForgottenEnvironmentResourceSchema = z.object({
  resourceId: z.string().min(1),
  resourceName: z.string().min(1),
  resourceType: z.string().min(1),
  resourceGroup: z.string().min(1),
  matchedPattern: z.string().min(1),
  matchedOn: z.enum(['name', 'tag']),
  matchedTagKey: z.string().optional(),
  createdAt: z.string().min(1),
  ageDays: z.number().int().min(0),
  monthlyCost: nonNegativeNumber,
  currency: z.string().min(1),
  isIdle: z.boolean(),
});

export const ForgottenEnvironmentReportSchema = z.object({
  resources: z.array(ForgottenEnvironmentResourceSchema),
  totalMonthlyCostAtRisk: nonNegativeNumber,
  resourcesInspected: z.number().int().min(0),
  resourcesWithConfirmedAge: z.number().int().min(0),
  summary: z.string().min(1),
});

/**
 * Coverage of a single governance tag (owner, environment, cost center) across
 * the inspected estate.
 */
export const TagCoverageSchema = z.object({
  tagKey: z.string().min(1),
  label: z.string().min(1),
  presentCount: z.number().int().min(0),
  missingCount: z.number().int().min(0),
  missingPercent: z.number().min(0).max(1),
});

/**
 * A resource group ranked by how much of its estate is missing governance tags.
 */
export const GovernanceRankingEntrySchema = z.object({
  subscriptionId: z.string().optional(),
  resourceGroup: z.string().min(1),
  resourceCount: z.number().int().min(0),
  missingAnyTagCount: z.number().int().min(0),
  missingAnyTagPercent: z.number().min(0).max(1),
});

export const GovernanceReportSchema = z.object({
  resourcesInspected: z.number().int().min(0),
  coverage: z.array(TagCoverageSchema),
  worstResourceGroups: z.array(GovernanceRankingEntrySchema),
  summary: z.string().min(1),
});

/**
 * Cost attributed to a single unit-economics key (e.g. an "app" or
 * "customer" tag value), built only from real billed cost already fetched —
 * never a projection.
 */
export const UnitEconomicsEntrySchema = z.object({
  key: z.string().min(1),
  monthlyCost: costAmount.nullable(),
  resourceCount: z.number().int().min(0),
  billedResourceCount: z.number().int().min(0),
  shareOfTaggedTotal: z.number().min(0).max(1).nullable(),
});

export const UnitEconomicsReportSchema = z.object({
  groupTagKey: z.string().min(1),
  month: z.string().regex(/^\d{4}-\d{2}$/),
  currency: z.string().min(1),
  ledgerQueriesComplete: z.boolean(),
  entries: z.array(UnitEconomicsEntrySchema),
  totalGroups: z.number().int().min(0),
  taggedMonthlyCost: costAmount.nullable(),
  untaggedMonthlyCost: costAmount.nullable(),
  untaggedResourceCount: z.number().int().min(0),
  missingCostResourceCount: z.number().int().min(0),
  conflictingTagResourceCount: z.number().int().min(0),
  conflictingTagBilledCost: costAmount,
  unmatchedBilledResourceCount: z.number().int().min(0),
  unmatchedBilledCost: costAmount,
  ledgerMonthlyCost: costAmount,
  summary: z.string().min(1),
});

export const BusinessMetricInputSchema = z.object({
  period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  tagKey: z.string().trim().min(1),
  tagValue: z.string().trim().min(1),
  unit: z.string().trim().min(1),
  quantity: nonNegativeNumber,
});

export const BusinessOutcomeObservationSchema = z.object({
  period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  tagKey: z.string().min(1),
  tagValue: z.string().min(1),
  unit: z.string().min(1),
  quantity: nonNegativeNumber,
  status: z.enum([
    'measured',
    'awaiting_closed_month',
    'no_billed_cost',
    'zero_business_volume',
    'multiple_currencies',
    'negative_net_cost',
  ]),
  currency: z.string().min(1).optional(),
  observedCost: costAmount.optional(),
  observedCostByCurrency: z.record(z.string(), costAmount).optional(),
  costPerUnit: nonNegativeNumber.optional(),
  spendChangePercent: z.number().finite().optional(),
  volumeChangePercent: z.number().finite().optional(),
  costPerUnitChangePercent: z.number().finite().optional(),
  efficiencyGap: nonNegativeNumber.optional(),
  interpretation: z.string().min(1),
});

export const BusinessOutcomeLedgerSchema = z.object({
  latestSettledMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
  observations: z.array(BusinessOutcomeObservationSchema),
  limitations: z.array(z.string().min(1)),
});

export const FinOpsInitiativeInputSchema = z.object({
  id: z.string().trim().min(1),
  appliedMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  description: z.string().trim().min(1),
  recommendationId: z.string().trim().min(1).optional(),
  sourceResourceIds: z.array(z.string().trim().min(1)),
  destinationResourceIds: z.array(z.string().trim().min(1)),
  tagKey: z.string().trim().min(1),
  tagValue: z.string().trim().min(1),
  unit: z.string().trim().min(1),
}).superRefine((initiative, context) => {
  if (initiative.sourceResourceIds.length === 0 && initiative.destinationResourceIds.length === 0) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'An initiative must identify at least one source or destination billing resource ID.',
    });
  }
  const allIds = [...initiative.sourceResourceIds, ...initiative.destinationResourceIds];
  if (new Set(allIds.map((id) => id.toLowerCase())).size !== allIds.length) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Resource IDs must be unique across initiative source and destination.',
    });
  }
});

export const FinOpsInitiativeLedgerItemSchema = z.object({
  initiative: FinOpsInitiativeInputSchema,
  status: z.enum([
    'improved',
    'regressed',
    'unchanged',
    'awaiting_post_period',
    'baseline_unavailable',
    'business_metrics_unavailable',
    'billing_unavailable',
    'currency_mismatch',
    'no_baseline_spend',
    'billing_adjustment',
  ]),
  baselineMonth: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  observedMonth: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  currency: z.string().min(1).optional(),
  baselineSourceSpend: costAmount.optional(),
  observedSourceSpend: costAmount.optional(),
  baselineDestinationSpend: costAmount.optional(),
  observedDestinationSpend: costAmount.optional(),
  baselineTotalSpend: costAmount.optional(),
  observedTotalSpend: costAmount.optional(),
  baselineVolume: nonNegativeNumber.optional(),
  observedVolume: nonNegativeNumber.optional(),
  baselineCostPerUnit: nonNegativeNumber.optional(),
  observedCostPerUnit: nonNegativeNumber.optional(),
  costPerUnitChangePercent: z.number().finite().optional(),
  sourceSpendReduction: z.number().finite().optional(),
  destinationSpendChange: z.number().finite().optional(),
  netSpendReduction: z.number().finite().optional(),
  explanation: z.string().min(1),
});

export const InitiativeBillingCoverageCheckSchema = z.object({
  initiativeId: z.string().min(1),
  period: z.string().regex(/^\d{4}-\d{2}$/),
  side: z.enum(['baseline', 'post']),
  subscriptionId: z.string().min(1),
  status: z.enum(['covered', 'unavailable']),
});

export const InitiativeBusinessMetricCheckSchema = z.object({
  initiativeId: z.string().min(1),
  side: z.enum(['baseline', 'post']),
  period: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  status: z.enum([
    'measured',
    'awaiting_closed_month',
    'no_billed_cost',
    'zero_business_volume',
    'multiple_currencies',
    'negative_net_cost',
    'missing_record',
  ]),
});

export const FinOpsInitiativeEvidenceIntegritySchema = z.object({
  initiativeCount: z.number().int().min(0),
  comparableCount: z.number().int().min(0),
  inconclusiveCount: z.number().int().min(0),
  businessMetricChecks: z.array(InitiativeBusinessMetricCheckSchema),
  billingCoverageChecks: z.array(InitiativeBillingCoverageCheckSchema),
});

export const FinOpsInitiativeLedgerSchema = z.object({
  latestSettledMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
  items: z.array(FinOpsInitiativeLedgerItemSchema),
  evidenceIntegrity: FinOpsInitiativeEvidenceIntegritySchema,
  limitations: z.array(z.string().min(1)),
});

/**
 * A single weighted dimension of the FinOps maturity score, each backed by a
 * metric already computed elsewhere in the report (WAF, ownership tagging,
 * governance, aging/forgotten findings) — the composite never introduces a
 * number that was not already derived from real data.
 */
export const MaturityDimensionSchema = z.object({
  name: z.string().min(1),
  score: z.number().min(0).max(100).nullable(),
  weight: z.number().min(0).max(1),
  evidence: z.string().min(1),
});

export const FinOpsMaturityScoreSchema = z.object({
  score: z.number().min(0).max(100).nullable(),
  grade: z.enum(['A', 'B', 'C', 'D', 'E']).nullable(),
  dimensions: z.array(MaturityDimensionSchema),
  summary: z.string().min(1),
});

export type CostEntry = z.infer<typeof CostEntrySchema>;
export type CostSummary = z.infer<typeof CostSummarySchema>;
export type CostTrend = z.infer<typeof CostTrendSchema>;
export type CostAnomaly = z.infer<typeof CostAnomalySchema>;
export type CostForecast = z.infer<typeof CostForecastSchema>;
export type Resource = z.infer<typeof ResourceSchema>;
export type ResourceMetric = z.infer<typeof ResourceMetricSchema>;
export type SavingsBasis = z.infer<typeof SavingsBasisSchema>;
export type Confidence = z.infer<typeof ConfidenceSchema>;
export type EvidenceMetric = z.infer<typeof EvidenceMetricSchema>;
export type BilledCost = z.infer<typeof BilledCostSchema>;
export type BillingRationale = z.infer<typeof BillingRationaleSchema>;
export type Evidence = z.infer<typeof EvidenceSchema>;
export type IdleResource = z.infer<typeof IdleResourceSchema>;
export type Recommendation = z.infer<typeof RecommendationSchema>;
export type CashCaptureItem = z.infer<typeof CashCaptureItemSchema>;
export type CashCapturePlan = z.infer<typeof CashCapturePlanSchema>;
export type ActionType = z.infer<typeof ActionTypeSchema>;
export type RemediationStep = z.infer<typeof RemediationStepSchema>;
export type RemediationPlan = z.infer<typeof RemediationPlanSchema>;
export type OwnerWaste = z.infer<typeof OwnerWasteSchema>;
export type OwnershipReport = z.infer<typeof OwnershipReportSchema>;
export type CostDelta = z.infer<typeof CostDeltaSchema>;
export type CostDiff = z.infer<typeof CostDiffSchema>;
export type ComparisonScope = z.infer<typeof ComparisonScopeSchema>;
export type ExecutiveSummary = z.infer<typeof ExecutiveSummarySchema>;
export type WafCheck = z.infer<typeof WafCheckSchema>;
export type WafScorecard = z.infer<typeof WafScorecardSchema>;
export type StaleRecommendation = z.infer<typeof StaleRecommendationSchema>;
export type InactionCost = z.infer<typeof InactionCostSchema>;
export type SavingsRealizationItem = z.infer<typeof SavingsRealizationItemSchema>;
export type SavingsRealization = z.infer<typeof SavingsRealizationSchema>;
export type DecisionCategory = z.infer<typeof DecisionCategorySchema>;
export type SavingsStatus = z.infer<typeof SavingsStatusSchema>;
export type Decision = z.infer<typeof DecisionSchema>;
export type DecisionEngineReport = z.infer<typeof DecisionEngineReportSchema>;
export type AgingResource = z.infer<typeof AgingResourceSchema>;
export type AgingReport = z.infer<typeof AgingReportSchema>;
export type CostAnomalyRootCause = z.infer<typeof CostAnomalyRootCauseSchema>;
export type ForgottenEnvironmentResource = z.infer<typeof ForgottenEnvironmentResourceSchema>;
export type ForgottenEnvironmentReport = z.infer<typeof ForgottenEnvironmentReportSchema>;
export type TagCoverage = z.infer<typeof TagCoverageSchema>;
export type GovernanceRankingEntry = z.infer<typeof GovernanceRankingEntrySchema>;
export type GovernanceReport = z.infer<typeof GovernanceReportSchema>;
export type UnitEconomicsEntry = z.infer<typeof UnitEconomicsEntrySchema>;
export type UnitEconomicsReport = z.infer<typeof UnitEconomicsReportSchema>;
export type BusinessMetricInput = z.infer<typeof BusinessMetricInputSchema>;
export type BusinessOutcomeObservation = z.infer<typeof BusinessOutcomeObservationSchema>;
export type BusinessOutcomeLedger = z.infer<typeof BusinessOutcomeLedgerSchema>;
export type FinOpsInitiativeInput = z.infer<typeof FinOpsInitiativeInputSchema>;
export type FinOpsInitiativeLedgerItem = z.infer<typeof FinOpsInitiativeLedgerItemSchema>;
export type FinOpsInitiativeEvidenceIntegrity = z.infer<typeof FinOpsInitiativeEvidenceIntegritySchema>;
export type FinOpsInitiativeLedger = z.infer<typeof FinOpsInitiativeLedgerSchema>;
export type MaturityDimension = z.infer<typeof MaturityDimensionSchema>;
export type FinOpsMaturityScore = z.infer<typeof FinOpsMaturityScoreSchema>;
