import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { Command, Flags } from '@oclif/core';
import ora from 'ora';

import { generateStaticReport } from '@/dashboard/report';
import type {
  BusinessMetricInput,
  CostDiff,
  CostEntry,
  CostSummary,
  FinOpsInitiativeInput,
  IdleResource,
  InactionCost,
  Resource,
} from '@/models';
import { AgingDetectorService } from '@/services/aging-detector';
import { AzureClientService, type AccessibleSubscription } from '@/services/azure-client';
import { CostAnalyzerService } from '@/services/cost-analyzer';
import type { ResourceCostLedger } from '@/services/cost-analyzer';
import { CostReconciliationService } from '@/services/cost-reconciliation';
import { CashCaptureService } from '@/services/cash-capture';
import { BusinessOutcomeLedgerService } from '@/services/business-outcome-ledger';
import { InitiativeLedgerService } from '@/services/initiative-ledger';
import type { ReportSnapshot } from '@/services/cost-diff';
import { CostDiffService } from '@/services/cost-diff';
import { SavingsRealizationService } from '@/services/savings-realization';
import { DecisionEngineService } from '@/services/decision-engine';
import { EnvironmentDetectorService } from '@/services/environment-detector';
import { ExecutiveSummaryService } from '@/services/executive-summary';
import { FinOpsMaturityScoreService } from '@/services/finops-maturity';
import { GovernanceReportService } from '@/services/governance-report';
import { OptimizerService } from '@/services/optimizer';
import { OwnershipService } from '@/services/ownership';
import { RemediationService } from '@/services/remediation';
import { ResourceDetectorService } from '@/services/resource-detector';
import { ResourceGraphService } from '@/services/resource-graph';
import { UnitEconomicsService } from '@/services/unit-economics';
import { costManagementQpuLimiter } from '@/utils/qpu-limiter';
import { InactionCostService } from '@/services/inaction-cost';
import { PricingService } from '@/services/pricing';
import { WafScorecardService } from '@/services/waf-scorecard';

/**
 * Builds a default, timestamped output filename for the generated report.
 */
const defaultOutputPath = (): string => {
  const stamp = new Date().toISOString().replace(/:/g, '-').slice(0, 16);
  return `azure-cost-report-${stamp}.html`;
};

/** Trailing months always fetched for anomaly detection, independent of --period,
 * because a meaningful trend needs several data points regardless of how short the
 * analyzed billing period is. */
const ANOMALY_DETECTION_MONTHS = 6;

/**
 * Resolves which subscriptions the report should cover. An explicit
 * subscription flag restricts the report to that subscription; otherwise every
 * enabled subscription the authenticated identity can access is discovered.
 *
 * AZURE_SUBSCRIPTION_ID is intentionally not used as an implicit restriction
 * here. It is still used by the single-subscription commands, but using it for
 * export would silently omit the other subscriptions visible to the identity.
 */
const resolveSubscriptions = async (
  azureClient: AzureClientService,
  explicitSubscription?: string,
): Promise<AccessibleSubscription[]> => {
  if (explicitSubscription) {
    return [{ id: explicitSubscription, displayName: explicitSubscription }];
  }

  return azureClient.listAccessibleSubscriptions();
};

const addBucket = (target: Record<string, number>, source: Record<string, number>): void => {
  for (const [key, value] of Object.entries(source)) {
    target[key] = (target[key] ?? 0) + value;
  }
};

/**
 * Merges per-subscription cost summaries into a single tenant-wide summary.
 */
const mergeCostSummaries = (summaries: CostSummary[]): CostSummary => {
  if (new Set(summaries.map((summary) => summary.currency)).size > 1) {
    throw new Error('Mixed billing currencies cannot be consolidated. Export each subscription separately with --subscription, or use investigate for per-currency FOCUS reconciliation.');
  }
  const merged: CostSummary = {
    period: summaries[0]?.period ?? 'N/A',
    totalAmount: 0,
    currency: summaries[0]?.currency ?? 'USD',
    byService: {},
    byResourceGroup: {},
    byLocation: {},
  };

  for (const summary of summaries) {
    merged.totalAmount += summary.totalAmount;
    addBucket(merged.byService, summary.byService);
    addBucket(merged.byResourceGroup, summary.byResourceGroup);
    addBucket(merged.byLocation, summary.byLocation);
  }

  return merged;
};

/**
 * Merges per-subscription resource cost ledgers into one, so the aging
 * detector can look up billed cost regardless of which subscription a
 * resource belongs to.
 */
const mergeResourceLedgers = (ledgers: ResourceCostLedger[], currency: string): ResourceCostLedger => {
  const merged: ResourceCostLedger = {
    currency,
    months: [...new Set(ledgers.flatMap((ledger) => ledger.months))].sort(),
    coveredMonths: [
      ...new Set(ledgers.flatMap((ledger) => ledger.coveredMonths ?? ledger.months)),
    ].sort(),
    completeMonths: (ledgers[0]?.completeMonths ?? []).filter((month) =>
      ledgers.every((ledger) => ledger.completeMonths?.includes(month)),
    ),
    resources: {},
  };

  for (const ledger of ledgers) {
    for (const [resourceId, months] of Object.entries(ledger.resources)) {
      merged.resources[resourceId] = { ...(merged.resources[resourceId] ?? {}), ...months };
    }
  }

  return merged;
};

/**
 * Generates a static, self-contained HTML report (same visual design as the live
 * dashboard) that can be opened offline in a browser or hosted as a static site.
 */
export default class ExportCommand extends Command {
  public static override description =
    'Export a static HTML report with costs, idle resources, and recommendations. Works standalone (no server) and is ideal for Azure Cloud Shell. When --subscription is omitted, every subscription the authenticated identity can access in its tenant is analyzed.';

  public static override flags = {
    subscription: Flags.string({
      char: 's',
      description: 'Azure subscription id override. When omitted, all accessible subscriptions are analyzed.',
    }),
    period: Flags.integer({
      char: 'p',
      description: 'Trailing months to analyze',
      min: 1,
      max: 12,
      default: 1,
    }),
    output: Flags.string({ char: 'o', description: 'Output HTML file path' }),
    compare: Flags.string({
      char: 'c',
      description:
        'Path to a previous report (HTML or JSON) for cost diff and billed-cost tracking on findings not observed again.',
    }),
    'owner-tags': Flags.string({
      description:
        'Comma-separated tag keys used to attribute waste to an owner (default: owner, team, costCenter, ...).',
    }),
    'business-metrics': Flags.string({
      description:
        'Optional CSV with monthly business volume (period,tag_key,tag_value,unit,quantity); --period must cover two closed months.',
    }),
    initiatives: Flags.string({
      description:
        'Optional JSON initiative manifest. Requires --business-metrics and tracks billed source/destination resource IDs per business unit.',
    }),
    currency: Flags.string({
      description: 'Currency for retail price lookups (ISO code, e.g. BRL). Defaults to the billing currency reported by Azure.',
    }),
    'no-remediation': Flags.boolean({
      description: 'Skip generating the executable remediation plan and apply-remediation.sh script.',
      default: false,
    }),
  };

  /**
   * Executes the command.
   */
  public async run(): Promise<void> {
    const { flags } = await this.parse(ExportCommand);
    const businessOutcomeService = new BusinessOutcomeLedgerService();
    const businessMetrics: BusinessMetricInput[] | undefined = flags['business-metrics']
      ? businessOutcomeService.parseCsv(await readFile(path.resolve(flags['business-metrics']), 'utf8'))
      : undefined;
    const initiativeService = new InitiativeLedgerService();
    const initiatives: FinOpsInitiativeInput[] | undefined = flags.initiatives
      ? initiativeService.parseJson(await readFile(path.resolve(flags.initiatives), 'utf8'))
      : undefined;
    if (initiatives && !businessMetrics) {
      throw new Error('--initiatives requires --business-metrics so the result can be normalized by business volume.');
    }
    const endDate = new Date();
    const startDate = new Date(
      Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth() - (flags.period - 1), 1),
    );
    const queryStartMonth = startDate.toISOString().slice(0, 7);
    const queryEndMonth = endDate.toISOString().slice(0, 7);
    if (businessMetrics) {
      const outsideQuery = businessMetrics.find(
        (metric) => metric.period < queryStartMonth || metric.period > queryEndMonth,
      );
      if (outsideQuery) {
        throw new Error(
          `Business metric ${outsideQuery.tagKey}=${outsideQuery.tagValue} (${outsideQuery.period}) is outside the ${flags.period}-month cost query window (${queryStartMonth}..${queryEndMonth}).`,
        );
      }
      businessOutcomeService.assertComparisonWindow(queryStartMonth, endDate.toISOString());
    }
    const spinner = ora('Discovering accessible Azure subscriptions...').start();

    try {
      const azureClient = new AzureClientService();
      const subscriptions = await resolveSubscriptions(azureClient, flags.subscription);
      const costAnalyzer = new CostAnalyzerService(azureClient);
      const optimizer = new OptimizerService();

      const perSubscriptionCosts: CostSummary[] = [];
      const idleResources: IdleResource[] = [];
      const warnings: string[] = [];
      let detectorCoverageComplete = true;
      const analyzedSubscriptions: AccessibleSubscription[] = [];
      const inventory: Resource[] = [];
      const resourceLedgers: ResourceCostLedger[] = [];
      const resourceLedgersBySubscription = new Map<string, ResourceCostLedger>();
      const taggedCostsBySubscription = new Map<string, Map<string, Awaited<ReturnType<CostAnalyzerService['queryCostsByTag']>>>>();
      const costEntries: CostEntry[] = [];
      const creationTimes = new Map<string, string>();

      let previousSnapshot: ReportSnapshot | undefined;
      if (flags.compare) {
        try {
          previousSnapshot = await new CostDiffService().loadSnapshot(path.resolve(flags.compare));
        } catch (error: unknown) {
          warnings.push(
            `Comparativo indisponível: ${error instanceof Error ? error.message : 'erro desconhecido'}`,
          );
        }
      }

      // Pricing is looked up in the currency Azure bills the tenant in, which is only
      // known after the first cost query, so the service is created lazily.
      let pricingService: PricingService | undefined = flags.currency
        ? new PricingService({ currency: flags.currency })
        : undefined;

      // Cost Management enforces its quota per tenant, so a wait triggered by one
      // subscription is surfaced as progress instead of looking like a freeze.
      costManagementQpuLimiter.setWaitReporter((delayMs, reason) => {
        const seconds = Math.ceil(delayMs / 1000);
        spinner.text =
          reason === 'throttled'
            ? `Limite do Cost Management atingido, aguardando ${seconds}s antes de continuar...`
            : `Respeitando a cota de consultas do Cost Management, aguardando ${seconds}s...`;
      });

      for (const [index, subscription] of subscriptions.entries()) {
        const progress = `subscription ${index + 1}/${subscriptions.length}: ${subscription.displayName}`;
        let analyzed = false;
        let subscriptionCostSucceeded = false;
        let subscriptionBillingCurrency: string | undefined;

        // Requests are issued sequentially rather than in parallel: Azure Cost
        // Management and Monitor throttle aggressively, and bursting across several
        // subscriptions at once is what triggers HTTP 429 responses.
        spinner.text = `Querying costs for ${progress}`;
        try {
          const summary = await costAnalyzer.queryCosts(
            subscription.id,
            startDate.toISOString().slice(0, 10),
            endDate.toISOString().slice(0, 10),
            'service',
          );
          perSubscriptionCosts.push(summary);
          subscriptionBillingCurrency = summary.currency;
          pricingService ??= new PricingService({ currency: summary.currency });
          analyzed = true;
          subscriptionCostSucceeded = true;
        } catch (error: unknown) {
          warnings.push(
            `Custos indisponíveis para "${subscription.displayName}": ${error instanceof Error ? error.message : 'erro desconhecido'}`,
          );
        }

        if (
          flags.currency && subscriptionBillingCurrency &&
          flags.currency.toUpperCase() !== subscriptionBillingCurrency.toUpperCase()
        ) {
          throw new Error(
            `Retail pricing currency ${flags.currency.toUpperCase()} does not match billing currency ${subscriptionBillingCurrency.toUpperCase()} for "${subscription.displayName}". Currency conversion is not supported.`,
          );
        }

        if (!subscriptionCostSucceeded) {
          if (businessMetrics) {
            throw new Error(
              `A análise de custo por resultado exige acesso completo ao Cost Management. Custos não puderam ser consultados para "${subscription.displayName}".`,
            );
          }
          warnings.push(
            `Assinatura "${subscription.displayName}" excluída da análise financeira: a moeda de faturamento não pôde ser confirmada.`,
          );
          detectorCoverageComplete = false;
          continue;
        }

        if (businessMetrics) {
          const subscriptionTagCosts = new Map<string, Awaited<ReturnType<CostAnalyzerService['queryCostsByTag']>>>();
          const tagKeys = new Map(
            businessMetrics.map((metric) => [metric.tagKey.toLowerCase(), metric.tagKey]),
          );
          for (const [normalizedTagKey, tagKey] of tagKeys) {
            spinner.text = `Querying historical costs by tag "${tagKey}" for ${progress}`;
            const tagValues = businessMetrics
              .filter((metric) => metric.tagKey.toLowerCase() === normalizedTagKey)
              .map((metric) => metric.tagValue);
            const uniqueTagValues = [...new Set(tagValues)];
            const taggedCosts = await costAnalyzer.queryCostsByTag(
              subscription.id,
              startDate.toISOString().slice(0, 10),
              endDate.toISOString().slice(0, 10),
              tagKey,
              uniqueTagValues,
            );
            subscriptionTagCosts.set(normalizedTagKey, taggedCosts);
          }
          taggedCostsBySubscription.set(subscription.id.toLowerCase(), subscriptionTagCosts);
        }

        spinner.text = `Detecting idle resources for ${progress}`;
        const resourceDetector = new ResourceDetectorService(azureClient, subscription.id, pricingService);
        let subscriptionFindings: IdleResource[] = [];
        try {
          subscriptionFindings = await resourceDetector.detectAll();
          const detectionWarnings = resourceDetector.getDetectionWarnings?.() ?? [];
          if (detectionWarnings.length > 0) detectorCoverageComplete = false;
          warnings.push(...detectionWarnings.map(
            (warning) => `${subscription.displayName}: ${warning}`,
          ));
          analyzed = true;
        } catch (error: unknown) {
          detectorCoverageComplete = false;
          warnings.push(
            `Detecção de recursos ociosos indisponível para "${subscription.displayName}": ${error instanceof Error ? error.message : 'erro desconhecido'}`,
          );
        }

        // Detection reasons about utilization and list prices, which is a projection of
        // what a resource would cost. Cost Management knows what it did cost. Claiming a
        // saving on something billed at zero, such as an App Service on the F1 Free tier,
        // is what makes a finance audience discard the entire report.
        //
        // Query billed resources even without idle findings: the worklist must
        // explain spend outside the detector inventory as well.
        if (subscriptionCostSucceeded) {
          spinner.text = `Fetching billed cost per resource for ${progress}`;
          try {
            const queriedLedger = await costAnalyzer.queryResourceCosts(
              subscription.id,
              startDate.toISOString().slice(0, 10),
              endDate.toISOString().slice(0, 10),
            );
            if (!subscriptionBillingCurrency) {
              throw new Error('Billing currency could not be confirmed.');
            }
            if (queriedLedger.currency !== null && queriedLedger.currency !== subscriptionBillingCurrency) {
              throw new Error(`Billing currencies do not match: ${subscriptionBillingCurrency} and ${queriedLedger.currency}.`);
            }
            if (queriedLedger.currency === null && Object.keys(queriedLedger.resources).length > 0) {
              throw new Error('Resource costs were returned without a confirmed billing currency.');
            }
            const ledger: ResourceCostLedger = {
              ...queriedLedger,
              currency: queriedLedger.currency ?? subscriptionBillingCurrency,
            };
            resourceLedgers.push(ledger);
            resourceLedgersBySubscription.set(subscription.id.toLowerCase(), ledger);

            if (subscriptionFindings.length > 0) {
              const reconciliation = new CostReconciliationService().reconcile(subscriptionFindings, ledger);
              subscriptionFindings = reconciliation.idleResources;

              if (reconciliation.discarded.length > 0) {
                warnings.push(
                  `${reconciliation.discarded.length} recurso(s) de "${subscription.displayName}" foram descartados por não gerarem custo faturado: ${reconciliation.discarded
                    .map((item) => item.name)
                    .join(', ')}.`,
                );
              }
            }
          } catch (error: unknown) {
            warnings.push(
              `Sem consulta de custo por recurso em "${subscription.displayName}": ${error instanceof Error ? error.message : 'erro desconhecido'}. As economias exibidas são projeções por preço de lista, e a medição de resoluções pode ficar indisponível.`,
            );
          }
        }

        // Anomaly detection needs a real monthly trend, only queried if the subscription
        // has valid Cost Management access.
        if (subscriptionCostSucceeded) {
          spinner.text = `Fetching monthly cost trend for ${progress}`;
          try {
            const entries = await costAnalyzer.getCostsByPeriod(ANOMALY_DETECTION_MONTHS, subscription.id);
            costEntries.push(...entries);
          } catch (error: unknown) {
            warnings.push(
              `Tendência de custo indisponível para detecção de anomalias em "${subscription.displayName}": ${error instanceof Error ? error.message : 'erro desconhecido'}`,
            );
          }
        }

        // Resource Graph is not subject to the same throttling as Cost Management, and
        // a failure here degrades to an empty map rather than raising, so it never
        // blocks the rest of the pipeline.
        spinner.text = `Confirming resource creation dates for ${progress}`;
        const subscriptionCreationTimes = await new ResourceGraphService(azureClient).getCreationTimes(subscription.id);
        for (const [resourceId, createdAt] of subscriptionCreationTimes) {
          creationTimes.set(resourceId, createdAt);
        }

        idleResources.push(...subscriptionFindings);

        // The inventory only feeds governance checks, so a failure here must not
        // discard the detection results that were already gathered successfully.
        try {
          inventory.push(...resourceDetector.getInventory());
        } catch {
          detectorCoverageComplete = false;
          warnings.push(`Inventário indisponível para "${subscription.displayName}"; indicadores de governança podem estar incompletos.`);
        }

        if (analyzed) {
          analyzedSubscriptions.push(subscription);
        }
      }

      if (analyzedSubscriptions.length === 0) {
        throw new Error(
          `No data could be collected from any subscription. ${warnings.join(' | ')}`,
        );
      }

      spinner.text = 'Generating recommendations and rendering report...';
      const recommendations = await optimizer.generateRecommendations(idleResources);
      const costs = mergeCostSummaries(perSubscriptionCosts);
      const subscriptionLabel =
        analyzedSubscriptions.length === 1 && analyzedSubscriptions[0]
          ? analyzedSubscriptions[0].id
          : `${analyzedSubscriptions.length} subscriptions: ${analyzedSubscriptions.map((subscription) => subscription.displayName).join(', ')}`;
      const comparisonScope = {
        subscriptionIds: subscriptions.map((subscription) => subscription.id.toLowerCase()).sort(),
        costQueriesComplete: perSubscriptionCosts.length === subscriptions.length,
        detectorCoverageComplete,
      };

      const generatedAt = new Date().toISOString();
      const businessOutcomeLedger = businessMetrics
        ? businessOutcomeService.build(businessMetrics, taggedCostsBySubscription, generatedAt)
        : undefined;
      const initiativeLedger = initiatives && businessOutcomeLedger
        ? initiativeService.build(initiatives, businessOutcomeLedger, resourceLedgersBySubscription, generatedAt)
        : undefined;

      const ownerTagKeys = flags['owner-tags']
        ?.split(',')
        .map((key) => key.trim())
        .filter(Boolean);
      const ownership = new OwnershipService(
        ownerTagKeys && ownerTagKeys.length > 0 ? ownerTagKeys : undefined,
      ).buildReport(idleResources);

      const waf = new WafScorecardService().evaluate({
        costs,
        idleResources,
        recommendations,
        resources: inventory,
        ownerTagKeys: ownerTagKeys && ownerTagKeys.length > 0 ? ownerTagKeys : undefined,
        subscriptionCount: analyzedSubscriptions.length,
        detectorCoverageComplete,
      });

      const mergedLedger = mergeResourceLedgers(resourceLedgers, costs.currency);

      const aging = new AgingDetectorService(ownerTagKeys && ownerTagKeys.length > 0 ? ownerTagKeys : undefined).detect(
        inventory,
        creationTimes,
        mergedLedger,
        idleResources,
      );

      const forgottenEnvironments = new EnvironmentDetectorService().detect(
        inventory,
        creationTimes,
        mergedLedger,
        idleResources,
      );

      const governance = new GovernanceReportService(
        ownerTagKeys && ownerTagKeys.length > 0 ? ownerTagKeys : undefined,
      ).buildReport(inventory, { detectorCoverageComplete });

      const unitEconomics = new UnitEconomicsService().build(inventory, mergedLedger, {
        ledgerQueriesComplete:
          analyzedSubscriptions.length === subscriptions.length &&
          resourceLedgers.length === subscriptions.length,
      });

      const maturityScore = new FinOpsMaturityScoreService().build({
        waf,
        governance,
        aging,
        forgottenEnvironments,
        coverageComplete: detectorCoverageComplete &&
          resourceLedgers.length === analyzedSubscriptions.length &&
          (mergedLedger.completeMonths?.length ?? 0) > 0,
      });

      // Anomalies are derived from the same cost entries already fetched per
      // subscription — no new estimate, just a different cut of real billed data.
      const anomalies = costAnalyzer.detectAnomalies(costEntries);

      // Comparing against a previous report is best-effort: a missing or malformed
      // baseline must never prevent the current report from being produced.
      let diff: CostDiff | undefined;
      if (previousSnapshot) {
        spinner.text = `Comparing against ${flags.compare}...`;
        try {
          diff = new CostDiffService().compare(previousSnapshot, {
            generatedAt,
            subscriptionId: subscriptionLabel,
            comparisonScope,
            costs,
            idleResources,
          });
        } catch (error: unknown) {
          warnings.push(
            `Comparativo indisponível: ${error instanceof Error ? error.message : 'erro desconhecido'}`,
          );
        }
      }

      // Reuses the same baseline as the cost diff: a recommendation that survived
      // from one report to the next is quantified debt, not a fresh suggestion.
      let inaction: InactionCost | undefined;
      if (previousSnapshot && diff) {
        inaction = new InactionCostService().analyze(previousSnapshot, idleResources);
      }

      const savingsRealization = previousSnapshot && diff
        ? new SavingsRealizationService().analyze(
            previousSnapshot,
            idleResources,
            generatedAt,
            resourceLedgersBySubscription,
          )
        : undefined;

      const remediationPlans = flags['no-remediation']
        ? []
        : new RemediationService().buildPlans(recommendations, idleResources);

      const decisionEngine = new DecisionEngineService().evaluate(recommendations, idleResources, costs.currency);
      const cashCapture = new CashCaptureService().build(
        recommendations, idleResources, generatedAt, costs.currency, resourceLedgersBySubscription,
      );

      const executiveSummary = new ExecutiveSummaryService().build({
        costs,
        idleResources,
        recommendations,
        ownership,
        diff,
        subscriptionCount: analyzedSubscriptions.length,
        warnings,
      });

      const html = generateStaticReport({
        generatedAt,
        subscriptionId: subscriptionLabel,
        comparisonScope,
        costs,
        idleResources,
        recommendations,
        warnings,
        executiveSummary,
        ownership,
        diff,
        remediationPlans,
        waf,
        inaction,
        savingsRealization,
        decisionEngine,
        cashCapture,
        businessOutcomeLedger,
        initiativeLedger,
        aging,
        forgottenEnvironments,
        governance,
        unitEconomics,
        maturityScore,
        anomalies,
        resourceLedgers,
        inventory,
      });

      const outputPath = path.resolve(flags.output ?? defaultOutputPath());
      await writeFile(outputPath, html, { encoding: 'utf8', mode: 0o600, flag: 'wx' });

      let scriptPath: string | undefined;
      if (remediationPlans.length > 0) {
        const candidate = path.join(path.dirname(outputPath), 'apply-remediation.sh');
        try {
          await writeFile(
            candidate,
            new RemediationService().buildApplyScript(remediationPlans),
            { encoding: 'utf8', mode: 0o700, flag: 'wx' },
          );
          scriptPath = candidate;
        } catch (error: unknown) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          warnings.push(`Script não gerado: ${candidate} já existe e não foi sobrescrito.`);
        }
      }

      const completion = `Report generated at ${outputPath} (${analyzedSubscriptions.length} subscription${analyzedSubscriptions.length === 1 ? '' : 's'} analyzed)`;
      if (warnings.length > 0) {
        spinner.warn(`${completion} — análise parcial: ${warnings.length} aviso(s); consulte a cobertura no relatório.`);
      } else {
        spinner.succeed(completion);
      }

      for (const warning of warnings) {
        this.warn(warning);
      }

      this.log('Open it directly in a browser, or host the file as-is (Azure Storage static website, App Service, etc.).');
      if (scriptPath) {
        this.log(
          `Remediation script written to ${scriptPath} — it runs in dry-run mode by default; use APPLY=true to execute.`,
        );
      }
    } catch (error: unknown) {
      spinner.fail(error instanceof Error ? error.message : 'Report generation failed');
      throw error;
    }
  }
}
