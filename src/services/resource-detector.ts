import { WebSiteManagementClient } from '@azure/arm-appservice';
import { ComputeManagementClient } from '@azure/arm-compute';
import { MonitorClient } from '@azure/arm-monitor';
import { NetworkManagementClient } from '@azure/arm-network';
import { SqlManagementClient } from '@azure/arm-sql';
import { StorageManagementClient } from '@azure/arm-storage';

import type { Confidence, Evidence, EvidenceMetric, IdleResource, Resource, ResourceMetric, SavingsBasis } from '@/models';
import { IdleResourceSchema } from '@/models';
import { AzureClientService } from '@/services/azure-client';
import type { PriceQuery } from '@/services/pricing';
import { PricingService } from '@/services/pricing';
import { AzureApiError } from '@/utils/errors';
import { createLogger } from '@/utils/logger';

type MetricPoint = { average?: number; total?: number; timestamp?: Date | string };
type MetricSeries = { data?: MetricPoint[] };
type MetricValue = { name?: { value?: string }; unit?: string; timeseries?: MetricSeries[] };
type MetricsResult = { value?: MetricValue[] };

type ResourceLike = {
  id?: string;
  name?: string;
  type?: string;
  location?: string;
  // The Site model returns `sku` as a plain string ("Free"), while most other
  // resources return an object. Both shapes must be representable or the string form
  // silently narrows to never and its values are never inspected.
  sku?: { name?: string; tier?: string } | string;
  tags?: Record<string, string>;
  properties?: Record<string, unknown>;
  [key: string]: unknown;
};

/**
 * Reads an ARM property regardless of where the payload places it.
 *
 * The Azure SDK for JS flattens the ARM "properties" envelope onto the resource
 * itself, so `disk.managedBy` is top level while the raw REST response nests it
 * under `disk.properties.managedBy`. Reading only the nested form silently yields
 * undefined for every resource, which turned every disk into a false orphan.
 */
const readProperty = <T>(resource: ResourceLike, key: string): T | undefined => {
  const flattened = resource[key];
  if (flattened !== undefined && flattened !== null) {
    return flattened as T;
  }

  const nested = resource.properties?.[key];
  return nested === undefined || nested === null ? undefined : (nested as T);
};

/**
 * A metric average of zero means "idle" only when there were samples to average.
 * An empty series means the resource was never measured, which happens for
 * resources created within the window, tiers that do not emit the metric, or
 * missing Monitoring Reader rights. Treating that silence as idleness is the
 * single largest source of false positives, so findings require real samples.
 */
const MIN_DATA_POINTS = 3;

/** Disk states in which the disk is in use even though no VM is running. */
const IN_USE_DISK_STATES = new Set(['attached', 'reserved', 'frozen', 'activesas', 'activesasfrozen', 'activeupload', 'readytoupload']);

/** App Service tiers that carry no compute charge, so there is nothing to save. */
const FREE_APP_SERVICE_TIERS = new Set(['free', 'shared', 'dynamic', 'flexconsumption']);

/**
 * SKU name codes for the same tiers. A site returns "F1" or "Free" depending on which
 * field is populated, and matching only one of the two forms lets free sites through.
 */
const FREE_APP_SERVICE_SKU_NAMES = new Set(['f1', 'd1', 'y1', 'fc1']);

/**
 * Decides whether an App Service runs on a tier that carries no compute charge.
 *
 * The Site model exposes `sku` as a plain string such as "Free", while the App Service
 * Plan exposes an object with `name` ("F1") and `tier` ("Free"). Reading `.tier` off the
 * string form yields undefined, which is what let F1 sites be reported as idle with a
 * savings figure attached even though they are never billed.
 */
const isFreeAppServiceSku = (app: ResourceLike): boolean => {
  const sku = app.sku;
  const candidates = [
    readSkuName(app),
    typeof sku === 'string' ? undefined : sku?.tier,
    readProperty<string>(app, 'sku'),
  ];

  return candidates.some((candidate) => {
    if (typeof candidate !== 'string') {
      return false;
    }

    const normalized = candidate.trim().toLowerCase().replace(/\s+/g, '');
    return FREE_APP_SERVICE_TIERS.has(normalized) || FREE_APP_SERVICE_SKU_NAMES.has(normalized);
  });
};

/** Reads the SKU name regardless of whether the payload uses the string or object form. */
const readSkuName = (resource: ResourceLike): string | undefined =>
  typeof resource.sku === 'string' ? resource.sku : resource.sku?.name;

type ComputeClientLike = {
  virtualMachines: { listAll: (options?: Record<string, unknown>) => AsyncIterable<ResourceLike> | Iterable<ResourceLike> };
  disks: { list: () => AsyncIterable<ResourceLike> | Iterable<ResourceLike> };
};

type AppServiceClientLike = {
  webApps: { list: () => AsyncIterable<ResourceLike> | Iterable<ResourceLike> };
  appServicePlans: {
    list: () => AsyncIterable<ResourceLike> | Iterable<ResourceLike>;
    listWebApps: (resourceGroupName: string, name: string) => AsyncIterable<ResourceLike> | Iterable<ResourceLike>;
  };
};

type StorageClientLike = {
  storageAccounts: { list: () => AsyncIterable<ResourceLike> | Iterable<ResourceLike> };
};

type SqlClientLike = {
  servers: { list: () => AsyncIterable<ResourceLike> | Iterable<ResourceLike> };
  databases: { listByServer: (resourceGroup: string, serverName: string) => AsyncIterable<ResourceLike> | Iterable<ResourceLike> };
};

type NetworkClientLike = {
  publicIPAddresses: { listAll: () => AsyncIterable<ResourceLike> | Iterable<ResourceLike> };
  loadBalancers: { listAll: () => AsyncIterable<ResourceLike> | Iterable<ResourceLike> };
};

type MonitorClientLike = {
  metrics: {
    list: (resourceId: string, options: Record<string, unknown>) => Promise<MetricsResult>;
  };
};

const resourceGroupFromId = (resourceId: string): string => {
  const match = resourceId.match(/resourceGroups\/([^/]+)/i);
  return match?.[1] ?? 'unknown-rg';
};

const toArray = async <T>(iterable: AsyncIterable<T> | Iterable<T>): Promise<T[]> => {
  const items: T[] = [];
  for await (const item of iterable) {
    items.push(item);
  }
  return items;
};

/**
 * Detects idle or underutilized Azure resources by correlating inventory and metrics.
 */
export class ResourceDetectorService {
  private readonly logger = createLogger({ service: 'resource-detector' });
  private readonly inventory = new Map<string, Resource>();
  private detectionWarnings: string[] = [];
  private readonly monitorClient: MonitorClientLike;
  private readonly computeClient: ComputeClientLike;
  private readonly networkClient: NetworkClientLike;
  private readonly storageClient: StorageClientLike;
  private readonly sqlClient: SqlClientLike;
  private readonly appServiceClient: AppServiceClientLike;

  public constructor(
    private readonly azureClient = new AzureClientService(),
    subscriptionIdOverride?: string,
    private readonly pricingService: PricingService = new PricingService(),
  ) {
    const credential = this.azureClient.getCredential();
    const subscriptionId = this.azureClient.getSubscriptionId(subscriptionIdOverride);
    this.monitorClient = new MonitorClient(credential, subscriptionId) as unknown as MonitorClientLike;
    this.computeClient = new ComputeManagementClient(credential, subscriptionId) as unknown as ComputeClientLike;
    this.networkClient = new NetworkManagementClient(credential, subscriptionId) as unknown as NetworkClientLike;
    this.storageClient = new StorageManagementClient(credential, subscriptionId) as unknown as StorageClientLike;
    this.sqlClient = new SqlManagementClient(credential, subscriptionId) as unknown as SqlClientLike;
    this.appServiceClient = new WebSiteManagementClient(credential, subscriptionId) as unknown as AppServiceClientLike;
  }

  /**
   * Detects virtual machines with consistently low CPU usage.
   */
  public async detectIdleVMs(): Promise<IdleResource[]> {
    return this.wrapDetection(async () => {
      // statusOnly brings the runtime power state in the same call. Without it a
      // stopped VM reports no CPU samples, which used to be read as "idle" and
      // priced as if stopping it would save the full compute charge.
      const vms = await toArray(this.computeClient.virtualMachines.listAll({ statusOnly: 'true' }));
      const idleResources: IdleResource[] = [];

      for (const vm of vms) {
        const resource = this.normalizeResource(vm, 'Microsoft.Compute/virtualMachines');
        const powerState = this.readPowerState(vm);

        if (powerState === 'deallocated') {
          // A deallocated VM already costs nothing for compute, so advising to stop
          // it is meaningless. The real waste is the disks it still holds.
          continue;
        }

        const metrics = await this.getMetrics(resource.id, 'Percentage CPU', 'PT1H', 'avg');
        if (metrics.length < MIN_DATA_POINTS) {
          continue;
        }

        const avgCpu = this.metricAverage(metrics);
        if (avgCpu < 5) {
          idleResources.push(
            await this.buildIdleResource({
              resource,
              reason: 'CPU média abaixo de 5% nos últimos 7 dias',
              metrics,
              idleScore: 92,
              fallbackMonthlySavings: 120,
              observationWindowDays: 7,
              priceQuery: this.buildVmPriceQuery(resource, vm),
              evidenceMetrics: [
                { label: 'CPU média', value: Number(avgCpu.toFixed(2)), unit: '%', threshold: 5, comparison: 'below' },
                { label: 'CPU máxima', value: Number(this.metricMax(metrics).toFixed(2)), unit: '%' },
              ],
            }),
          );
        }
      }

      return idleResources;
    }, 'Failed to detect idle VMs');
  }

  /**
   * Extracts the runtime power state from the instance view status list, where it
   * appears as a code such as "PowerState/deallocated".
   */
  private readPowerState(vm: ResourceLike): string | undefined {
    const instanceView = readProperty<{ statuses?: { code?: string }[] }>(vm, 'instanceView');
    const statuses = instanceView?.statuses ?? [];

    for (const status of statuses) {
      const code = status.code ?? '';
      if (code.toLowerCase().startsWith('powerstate/')) {
        return code.slice('powerstate/'.length).toLowerCase();
      }
    }

    return undefined;
  }

  /**
   * Detects App Services with low request volume.
   */
  public async detectIdleAppServices(): Promise<IdleResource[]> {
    return this.wrapDetection(async () => {
      const apps = await toArray(this.appServiceClient.webApps.list());
      const idleResources: IdleResource[] = [];

      for (const app of apps) {
        const resource = this.normalizeResource(app, 'Microsoft.Web/sites');

        // Free, Shared and Consumption plans carry no fixed compute charge, so
        // there is no monthly saving to claim by shutting the site down.
        if (isFreeAppServiceSku(app)) {
          continue;
        }

        const metrics = await this.getMetrics(resource.id, 'Requests', 'P1D', 'sum');
        if (metrics.length < MIN_DATA_POINTS) {
          continue;
        }

        const dailyRequests = this.metricAverage(metrics);
        if (dailyRequests < 100) {
          idleResources.push(
            await this.buildIdleResource({
              resource,
              reason: 'Menos de 100 requisições por dia',
              metrics,
              idleScore: 78,
              fallbackMonthlySavings: 65,
              observationWindowDays: 30,
              evidenceMetrics: [
                { label: 'Requisições por dia', value: Number(dailyRequests.toFixed(2)), unit: 'req/dia', threshold: 100, comparison: 'below' },
              ],
            }),
          );
        }
      }

      return idleResources;
    }, 'Failed to detect idle App Services');
  }

  /**
   * Detects App Service Plans that waste their reserved capacity: either the
   * plan hosts no application at all, or every application it hosts is
   * consistently idle.
   *
   * The site-level detector above cannot see this: a plan with zero apps has no
   * site to iterate, and a plan whose apps are each individually flagged still
   * hides the fact that the whole reserved capacity behind them is unused. Both
   * cases are billed in full regardless of usage, per the App Service Plan
   * billing model, so they are the highest-confidence waste this tool can report.
   */
  public async detectIdleAppServicePlans(): Promise<IdleResource[]> {
    return this.wrapDetection(async () => {
      const plans = await toArray(this.appServiceClient.appServicePlans.list());
      const idleResources: IdleResource[] = [];

      for (const plan of plans) {
        const resource = this.normalizeResource(plan, 'Microsoft.Web/serverFarms');

        // Free, Shared, Consumption and Flex Consumption plans carry no reserved
        // compute charge, so there is no fixed cost to eliminate.
        if (isFreeAppServiceSku(plan)) {
          continue;
        }

        const priceQuery = this.buildAppServicePlanPriceQuery(resource, plan);

        // `numberOfSites` on the list payload is known to be stale or wrong for some
        // plans (an ARM caching quirk), so it can never be the sole basis for an
        // "empty plan" finding — that would report an orphan for a plan that
        // genuinely hosts apps. `listWebApps` queries the apps actually bound to
        // this plan and is the same source of truth the Azure Portal uses, so it
        // is the authoritative count here.
        const actualSiteCount = await this.countWebAppsOnPlan(resource);
        if (actualSiteCount === undefined) {
          // Could not confirm independently (missing permission or API failure).
          // Skip rather than risk a false positive the user cannot trust.
          continue;
        }

        if (actualSiteCount === 0) {
          idleResources.push(
            await this.buildIdleResource({
              resource,
              reason: 'App Service Plan sem nenhum aplicativo implantado (confirmado via listagem de apps do plano), mas continua reservando instâncias e sendo cobrado integralmente',
              metrics: [],
              idleScore: 97,
              fallbackMonthlySavings: 75,
              observationWindowDays: 0,
              priceQuery,
              evidenceMetrics: [
                { label: 'Aplicativos hospedados', value: 0, unit: 'apps', threshold: 0, comparison: 'equals' },
              ],
            }),
          );
          continue;
        }

        const cpuMetrics = await this.getMetrics(resource.id, 'CpuPercentage', 'PT1H', 'avg');
        if (cpuMetrics.length < MIN_DATA_POINTS) {
          continue;
        }

        const memoryMetrics = await this.getMetrics(resource.id, 'MemoryPercentage', 'PT1H', 'avg');
        const avgCpu = this.metricAverage(cpuMetrics);
        const avgMemory = memoryMetrics.length > 0 ? this.metricAverage(memoryMetrics) : undefined;

        if (avgCpu < 10 && (avgMemory === undefined || avgMemory < 30)) {
          idleResources.push(
            await this.buildIdleResource({
              resource,
              reason: `Plano com ${actualSiteCount} aplicativo(s) hospedado(s) e CPU média abaixo de 10% nos últimos 7 dias`,
              metrics: cpuMetrics,
              idleScore: 68,
              fallbackMonthlySavings: 90,
              observationWindowDays: 7,
              priceQuery,
              evidenceMetrics: [
                { label: 'CPU média do plano', value: Number(avgCpu.toFixed(2)), unit: '%', threshold: 10, comparison: 'below' },
                ...(avgMemory !== undefined
                  ? [{ label: 'Memória média do plano', value: Number(avgMemory.toFixed(2)), unit: '%' } satisfies EvidenceMetric]
                  : []),
              ],
            }),
          );
        }
      }

      return idleResources;
    }, 'Failed to detect idle App Service Plans');
  }

  /**
   * Counts the apps actually bound to an App Service Plan by querying the plan's
   * own `listWebApps` endpoint, the same data source the Azure Portal uses.
   *
   * This exists because the `numberOfSites` field on `appServicePlans.list()` is a
   * denormalized counter that Azure has been observed to leave stale or at zero
   * even when apps are deployed on the plan. Trusting it directly turned real,
   * in-use plans into false "orphan" findings — the single worst kind of mistake
   * for a report meant to be acted on. Returns `undefined` when the count cannot
   * be confirmed (missing permission or API failure), so the caller can skip the
   * finding instead of guessing.
   */
  private async countWebAppsOnPlan(resource: Resource): Promise<number | undefined> {
    try {
      const resourceGroup = resourceGroupFromId(resource.id);
      const planName = resource.name;
      // Wrapped in the same retry/backoff used for metrics: this call adds one
      // extra ARM request per plan, and Azure throttles aggressively, so it must
      // absorb 429s the same way the rest of the client does instead of failing fast.
      const apps = await this.azureClient.executeWithRetry(() =>
        toArray(this.appServiceClient.appServicePlans.listWebApps(resourceGroup, planName)),
      );
      return apps.length;
    } catch (error) {
      this.logger.warn('Could not confirm app count for App Service Plan; skipping finding', {
        resourceId: resource.id,
        error: error instanceof Error ? error.message : 'unknown',
      });
      return undefined;
    }
  }

  /**
   * Detects storage accounts with no recent access patterns.
   */
  public async detectIdleStorage(): Promise<IdleResource[]> {
    return this.wrapDetection(async () => {
      const accounts = await toArray(this.storageClient.storageAccounts.list());
      const idleResources: IdleResource[] = [];

      for (const account of accounts) {
        const resource = this.normalizeResource(account, 'Microsoft.Storage/storageAccounts');
        const metrics = await this.getMetrics(resource.id, 'Transactions', 'P1D', 'sum');
        if (metrics.length < MIN_DATA_POINTS) {
          continue;
        }

        const avgTransactions = this.metricAverage(metrics);
        if (avgTransactions === 0) {
          idleResources.push(
            await this.buildIdleResource({
              resource,
              reason: 'Sem transações de storage nos últimos 30 dias',
              metrics,
              idleScore: 85,
              fallbackMonthlySavings: 40,
              observationWindowDays: 30,
              evidenceMetrics: [
                { label: 'Transações', value: 0, unit: 'operações', threshold: 0, comparison: 'equals' },
              ],
            }),
          );
        }
      }

      return idleResources;
    }, 'Failed to detect idle storage');
  }

  /**
   * Detects SQL databases with low DTU consumption.
   */
  public async detectIdleSqlDatabases(): Promise<IdleResource[]> {
    return this.wrapDetection(async () => {
      const servers = await toArray(this.sqlClient.servers.list());
      const idleResources: IdleResource[] = [];

      for (const server of servers) {
        const serverId = server.id ?? '';
        const resourceGroup = resourceGroupFromId(serverId);
        const databases = await toArray(this.sqlClient.databases.listByServer(resourceGroup, server.name ?? ''));

        for (const database of databases) {
          const resource = this.normalizeResource(database, 'Microsoft.Sql/servers/databases');

          // The master database is metadata created by Azure and carries no charge.
          if (resource.name.toLowerCase() === 'master') {
            continue;
          }

          // Only DTU-based databases emit dtu_consumption_percent; the vCore model
          // reports cpu_percent instead. Reading just the former left every vCore
          // database with an empty series, which used to be scored as idle.
          const usage = await this.readSqlUsage(resource.id);
          if (!usage || usage.metrics.length < MIN_DATA_POINTS) {
            continue;
          }

          if (usage.average < 5) {
            idleResources.push(
              await this.buildIdleResource({
                resource,
                reason: `Consumo de ${usage.label} abaixo de 5%`,
                metrics: usage.metrics,
                idleScore: 80,
                fallbackMonthlySavings: 90,
                observationWindowDays: 7,
                evidenceMetrics: [
                  { label: `${usage.label} médio`, value: Number(usage.average.toFixed(2)), unit: '%', threshold: 5, comparison: 'below' },
                ],
              }),
            );
          }
        }
      }

      return idleResources;
    }, 'Failed to detect idle SQL databases');
  }

  /**
   * Detects deallocated VMs whose disks keep being billed.
   *
   * Stopping a VM removes the compute charge but not the storage one, so a machine
   * that has been off for months still costs money every day. This is the finding
   * that replaces the old, incorrect one where the same disks were reported as
   * orphaned even though they belong to a VM the customer intends to start again.
   */
  public async detectStoppedVMsWithBilledDisks(): Promise<IdleResource[]> {
    return this.wrapDetection(async () => {
      const vms = await toArray(this.computeClient.virtualMachines.listAll({ statusOnly: 'true' }));
      const stopped = vms.filter((vm) => this.readPowerState(vm) === 'deallocated');

      if (stopped.length === 0) {
        return [];
      }

      const disksById = new Map(
        (await toArray(this.computeClient.disks.list())).map((disk) => [String(disk.id ?? '').toLowerCase(), disk]),
      );

      const findings: IdleResource[] = [];

      for (const vm of stopped) {
        const normalized = this.normalizeResource(vm, 'Microsoft.Compute/virtualMachines');
        const diskIds = [...new Map(this.attachedDiskIds(vm).map((id) => [id.toLowerCase(), id])).values()];
        const disks = diskIds
          .map((id) => disksById.get(id.toLowerCase()))
          .filter((disk): disk is ResourceLike => disk !== undefined);

        if (diskIds.length === 0) {
          continue;
        }

        const resource = {
          ...normalized,
          billingResourceIds: diskIds,
        };
        this.inventory.set(resource.id, resource);
        const monthlyCost = disks.length === diskIds.length ? await this.sumDiskMonthlyCost(disks) : undefined;
        const sizes = disks
          .map((disk) => Number(readProperty<number>(disk, 'diskSizeGB') ?? 0))
          .filter((size) => Number.isSafeInteger(size) && size > 0);
        const totalGb = sizes.reduce((sum, size) => sum + size, 0);

        findings.push(
          await this.buildIdleResource({
            resource,
            reason: disks.length === diskIds.length
              ? 'VM desligada (deallocated), mas os discos provisionados podem continuar gerando cobranças'
              : 'VM desligada (deallocated) com discos referenciados; inventário de discos incompleto',
            metrics: [],
            idleScore: 90,
            fallbackMonthlySavings: monthlyCost ?? 30 * diskIds.length,
            observationWindowDays: 0,
            evidenceMetrics: [
              { label: 'Discos anexados', value: diskIds.length, unit: 'discos' },
              ...(disks.length === diskIds.length ? [] : [{ label: 'Discos disponíveis no inventário', value: disks.length, unit: 'discos' }]),
              ...(sizes.length === 0 ? [] : [{
                label: sizes.length === diskIds.length ? 'Armazenamento provisionado' : 'Armazenamento dos discos com tamanho conhecido',
                value: totalGb,
                unit: 'GB',
              }]),
            ],
            ...(monthlyCost === undefined
              ? {}
              : {
                  savingsOverride: {
                    amount: monthlyCost,
                    detail: `Soma do preço de lista dos ${disks.length} disco(s) que permanecem provisionados enquanto a VM está desligada.`,
                  },
                }),
          }),
        );
      }

      return findings;
    }, 'Failed to detect stopped VMs with billed disks');
  }

  /** Collects the managed disk IDs referenced by the VM storage profile. */
  private attachedDiskIds(vm: ResourceLike): string[] {
    const profile = readProperty<{
      osDisk?: { managedDisk?: { id?: string } };
      dataDisks?: { managedDisk?: { id?: string } }[];
    }>(vm, 'storageProfile');

    const ids = [profile?.osDisk?.managedDisk?.id, ...(profile?.dataDisks ?? []).map((disk) => disk.managedDisk?.id)];

    return ids.filter((id): id is string => typeof id === 'string' && id.length > 0);
  }

  /**
   * Adds up the list price of the given disks. Returns undefined when any of them
   * cannot be priced, so a partial sum is never presented as a precise figure.
   */
  private async sumDiskMonthlyCost(disks: ResourceLike[]): Promise<number | undefined> {
    let total = 0;

    for (const disk of disks) {
      const resource = this.toResource(disk, 'Microsoft.Compute/disks');
      const sizeGb = Number(readProperty<number>(disk, 'diskSizeGB') ?? 0);
      const query = this.buildDiskPriceQuery(resource, sizeGb, disk);
      const price = query ? await this.pricingService.getMonthlyPrice(query) : undefined;

      if (!price) {
        return undefined;
      }

      total += price.amount;
    }

    return Number(total.toFixed(2));
  }

  /**
   * Reads database utilization across both purchasing models, preferring whichever
   * one actually reported samples.
   */
  private async readSqlUsage(resourceId: string): Promise<{ metrics: ResourceMetric[]; average: number; label: string } | undefined> {
    const candidates: { metric: string; label: string }[] = [
      { metric: 'dtu_consumption_percent', label: 'DTU' },
      { metric: 'cpu_percent', label: 'CPU' },
    ];

    for (const candidate of candidates) {
      let metrics: ResourceMetric[];
      try {
        metrics = await this.getMetrics(resourceId, candidate.metric, 'PT1H', 'avg');
      } catch (error: unknown) {
        const failure = error as { statusCode?: number; message?: string };
        if (failure.statusCode === 400 &&
          /failed to find metric configuration|not a valid metric|metric.*not supported/i.test(failure.message ?? '')) {
          continue;
        }
        throw error;
      }
      if (metrics.length >= MIN_DATA_POINTS) {
        return { metrics, average: this.metricAverage(metrics), label: candidate.label };
      }
    }

    return undefined;
  }

  /**
   * Detects unattached managed disks.
   */
  public async detectUnattachedDisks(): Promise<IdleResource[]> {
    return this.wrapDetection(async () => {
      const disks = await toArray(this.computeClient.disks.list());
      // Every disk is normalized so the inventory reflects the whole estate, not
      // only the orphans, which would bias governance metrics such as tag coverage.
      const normalized = disks.map((disk) => ({ disk, resource: this.normalizeResource(disk, 'Microsoft.Compute/disks') }));
      const unattached = normalized.filter(({ disk }) => this.isOrphanedDisk(disk));

      return Promise.all(
        unattached.map(async ({ disk, resource }) => {
          const sizeGb = Number(readProperty<number>(disk, 'diskSizeGB') ?? 0);

          return this.buildIdleResource({
            resource,
            reason: 'Disco não está anexado a nenhuma VM',
            metrics: [],
            idleScore: 95,
            fallbackMonthlySavings: 30,
            observationWindowDays: 0,
            evidenceMetrics: Number.isSafeInteger(sizeGb) && sizeGb > 0 ? [{ label: 'Tamanho do disco', value: sizeGb, unit: 'GB' }] : [],
            priceQuery: this.buildDiskPriceQuery(resource, sizeGb, disk),
          });
        }),
      );
    }, 'Failed to detect unattached disks');
  }

  /**
   * A disk is only orphaned when Azure itself reports it as Unattached.
   *
   * `managedBy` alone is not enough: a disk attached to a stopped-deallocated VM
   * keeps its owner and is reported by Azure as "Reserved", not "Unattached".
   * Deleting it would destroy a machine the customer intends to start again, so
   * every in-use state is excluded even when no VM is currently running.
   */
  private isOrphanedDisk(disk: ResourceLike): boolean {
    if (readProperty<string>(disk, 'managedBy')) {
      return false;
    }

    const attachedToMany = readProperty<string[]>(disk, 'managedByExtended') ?? [];
    if (attachedToMany.length > 0) {
      return false;
    }

    const diskState = readProperty<string>(disk, 'diskState');
    if (diskState) {
      return !IN_USE_DISK_STATES.has(diskState.toLowerCase());
    }

    // Without a reported state, the absence of an owner is the only evidence left.
    return true;
  }

  /**
   * Detects public IPs that are not associated with resources.
   */
  public async detectUnusedPublicIPs(): Promise<IdleResource[]> {
    return this.wrapDetection(async () => {
      const ips = await toArray(this.networkClient.publicIPAddresses.listAll());
      const normalized = ips.map((ip) => ({ ip, resource: this.normalizeResource(ip, 'Microsoft.Network/publicIPAddresses') }));
      const unused = normalized.filter(({ ip }) => this.isUnusedPublicIp(ip));

      return Promise.all(
        unused.map(async ({ resource }) =>
          this.buildIdleResource({
            resource,
            reason: 'Public IP não está associado a nenhum recurso',
            metrics: [],
            idleScore: 88,
            fallbackMonthlySavings: 15,
            observationWindowDays: 0,
          }),
        ),
      );
    }, 'Failed to detect unused public IPs');
  }

  /**
   * Detects load balancers with no backend pool associations.
   */
  public async detectUnusedLoadBalancers(): Promise<IdleResource[]> {
    return this.wrapDetection(async () => {
      const loadBalancers = await toArray(this.networkClient.loadBalancers.listAll());
      const normalized = loadBalancers.map((lb) => ({ lb, resource: this.normalizeResource(lb, 'Microsoft.Network/loadBalancers') }));
      const unused = normalized.filter(({ lb }) => this.isUnusedLoadBalancer(lb));

      return Promise.all(
        unused.map(async ({ resource }) =>
          this.buildIdleResource({
            resource,
            reason: 'Load balancer sem backend pools configurados',
            metrics: [],
            idleScore: 84,
            fallbackMonthlySavings: 25,
            observationWindowDays: 0,
          }),
        ),
      );
    }, 'Failed to detect unused load balancers');
  }

  /**
   * A public IP is only wasted when nothing points at it.
   *
   * Besides NIC associations, an address can be consumed by a NAT Gateway or be
   * carved out of a Public IP Prefix, and in neither case does it expose an
   * ipConfiguration. Flagging those would recommend deleting an address that a
   * gateway depends on. A Basic dynamic address is also excluded because Azure
   * only assigns and bills it once it is attached.
   */
  private isUnusedPublicIp(ip: ResourceLike): boolean {
    if (readProperty<unknown>(ip, 'ipConfiguration')) {
      return false;
    }

    if (readProperty<unknown>(ip, 'natGateway') || readProperty<unknown>(ip, 'publicIPPrefix')) {
      return false;
    }

    const allocation = String(readProperty<string>(ip, 'publicIPAllocationMethod') ?? '').toLowerCase();
    const tier = String(readSkuName(ip) ?? '').toLowerCase();

    return !(tier === 'basic' && allocation === 'dynamic');
  }

  /**
   * A load balancer is only wasted when it is billed and carries no traffic path.
   *
   * Basic load balancers are free, so recommending their removal produces savings
   * that do not exist. A Standard balancer with a backend pool that has no members
   * is just as idle as one with no pool at all, so membership is what is measured.
   */
  private isUnusedLoadBalancer(lb: ResourceLike): boolean {
    const tier = String(readSkuName(lb) ?? '').toLowerCase();
    if (tier === 'basic') {
      return false;
    }

    const pools = readProperty<{ backendIPConfigurations?: unknown[]; loadBalancerBackendAddresses?: unknown[] }[]>(lb, 'backendAddressPools') ?? [];
    if (pools.length === 0) {
      return true;
    }

    return pools.every(
      (pool) => (pool.backendIPConfigurations?.length ?? 0) === 0 && (pool.loadBalancerBackendAddresses?.length ?? 0) === 0,
    );
  }

  /**
   * Runs every detector and returns a consolidated list.
   */
  /**
   * Runs every detector and merges the findings.
   *
   * Uses `allSettled` rather than `all` on purpose: each detector already retries
   * transient failures internally, but Azure's aggressive throttling means one
   * resource type can still exhaust its retry budget. Failing the whole report
   * because a single detector (say, App Service Plans) hit a 429 would silently
   * discard every other resource type that succeeded — the exact failure mode
   * that made "Recursos Ociosos" and "Recomendações" come back completely empty.
   * A partial report with a warning is always better than an empty one.
   */
  public async detectAll(): Promise<IdleResource[]> {
    const detectors: [string, () => Promise<IdleResource[]>][] = [
      ['VMs', () => this.detectIdleVMs()],
      ['App Services', () => this.detectIdleAppServices()],
      ['App Service Plans', () => this.detectIdleAppServicePlans()],
      ['Storage', () => this.detectIdleStorage()],
      ['SQL Databases', () => this.detectIdleSqlDatabases()],
      ['Managed Disks', () => this.detectUnattachedDisks()],
      ['Public IPs', () => this.detectUnusedPublicIPs()],
      ['Load Balancers', () => this.detectUnusedLoadBalancers()],
      ['Stopped VMs', () => this.detectStoppedVMsWithBilledDisks()],
    ];

    const settled = await Promise.allSettled(detectors.map(([, run]) => run()));
    const results: IdleResource[] = [];
    const warnings: string[] = [];

    settled.forEach((outcome, index) => {
      const [label] = detectors[index] ?? ['unknown'];
      if (outcome.status === 'fulfilled') {
        results.push(...outcome.value);
      } else {
        warnings.push(`Detector "${label}" indisponível: cobertura parcial; ausência de achados não comprova ausência de desperdício.`);
        this.logger.warn(`Detector "${label}" indisponível; consulte os avisos de cobertura do relatório.`);
        this.logger.debug('Detector failure details', {
          error: outcome.reason instanceof Error ? outcome.reason.message : 'unknown',
        });
      }
    });

    this.detectionWarnings = warnings;
    return results.sort((left, right) => right.estimatedMonthlySavings - left.estimatedMonthlySavings);
  }

  public getDetectionWarnings(): string[] {
    return [...this.detectionWarnings];
  }

  /**
   * Maps the shorthand aggregation identifiers used across this service to the
   * capitalized aggregation type names required by the Azure Monitor Metrics API.
   */
  private normalizeAggregation(aggregation: string): string {
    const aggregationMap: Record<string, string> = {
      avg: 'Average',
      average: 'Average',
      sum: 'Total',
      total: 'Total',
      min: 'Minimum',
      minimum: 'Minimum',
      max: 'Maximum',
      maximum: 'Maximum',
      count: 'Count',
      last: 'Last',
      none: 'None',
    };

    return aggregationMap[aggregation.toLowerCase()] ?? aggregation;
  }

  private async wrapDetection<T>(operation: () => Promise<T>, message: string): Promise<T> {
    try {
      return await operation();
    } catch (error: unknown) {
      this.logger.debug(message, { error: error instanceof Error ? error.message : 'unknown' });
      throw new AzureApiError(message, 500, error);
    }
  }

  private async getMetrics(resourceId: string, metricName: string, interval: string, aggregation: string): Promise<ResourceMetric[]> {
    // The Azure Monitor Metrics API only accepts capitalized aggregation type names
    // (e.g. "Average", "Total"), not the lowercase shorthand used internally here.
    const normalizedAggregation = this.normalizeAggregation(aggregation);
    const result = await this.azureClient.executeWithRetry(() =>
      this.monitorClient.metrics.list(resourceId, {
        timespan: this.buildTimespan(aggregation === 'sum' ? 30 : 7),
        interval,
        metricnames: metricName,
        aggregation: normalizedAggregation,
      }),
    );

    return (result.value ?? []).flatMap((metric) =>
      (metric.timeseries ?? []).flatMap((series) =>
        (series.data ?? []).filter((point) =>
          Number.isFinite(point.average ?? point.total),
        ).map((point) => ({
          resourceId,
          metricName: metric.name?.value ?? metricName,
          value: point.average ?? point.total ?? 0,
          unit: metric.unit ?? 'Count',
          timestamp: (point.timestamp instanceof Date ? point.timestamp : new Date(point.timestamp ?? Date.now())).toISOString(),
        } satisfies ResourceMetric)),
      ),
    );
  }

  /**
   * Resources seen during detection, including healthy ones. This is limited to
   * supported detectors and may be partial; it is not a full estate inventory.
   */
  public getInventory(): Resource[] {
    return Array.from(this.inventory.values());
  }

  private normalizeResource(resource: ResourceLike, fallbackType: string): Resource {
    const normalized = this.toResource(resource, fallbackType);
    this.inventory.set(normalized.id, normalized);
    return normalized;
  }

  private toResource(resource: ResourceLike, fallbackType: string): Resource {
    const billingParent = readProperty<unknown>(resource, 'serverFarmId')
      ?? readProperty<unknown>(resource, 'elasticPoolId');
    return {
      id: resource.id ?? `${fallbackType}/${resource.name ?? 'unknown'}`,
      name: resource.name ?? 'unknown',
      type: resource.type ?? fallbackType,
      resourceGroup: resourceGroupFromId(resource.id ?? ''),
      location: resource.location ?? 'global',
      sku: this.readSku(resource),
      tags: resource.tags ?? {},
      status: String(readProperty<string>(resource, 'provisioningState') ?? 'unknown'),
      ...(typeof billingParent === 'string' && billingParent.length > 0
        ? { billingResourceIds: [billingParent] } : {}),
    };
  }

  /**
   * Resolves the SKU that identifies the resource in the price catalog.
   *
   * Virtual machines carry no `sku` field: their size lives in the hardware
   * profile. Reading only `sku.name` labelled every VM as "standard", which never
   * matches a meter and silently pushed every VM back to the coarse estimate.
   */
  private readSku(resource: ResourceLike): string {
    const vmSize = readProperty<{ vmSize?: string }>(resource, 'hardwareProfile')?.vmSize;
    return vmSize ?? readSkuName(resource) ?? 'standard';
  }

  /**
   * Builds a finding with a savings figure backed by the real Azure list price
   * whenever it can be resolved, plus the evidence that supports the claim.
   *
   * The fallback amount is only a last resort: it is a coarse average that cannot
   * distinguish a B1s from an M128ms, so findings that rely on it are explicitly
   * marked as low confidence instead of being presented as precise numbers.
   */
  private async buildIdleResource(options: {
    resource: Resource;
    reason: string;
    metrics: ResourceMetric[];
    idleScore: number;
    fallbackMonthlySavings: number;
    observationWindowDays: number;
    evidenceMetrics?: EvidenceMetric[];
    priceQuery?: PriceQuery | undefined;
    /** Savings already resolved by the caller, e.g. the sum of several meters. */
    savingsOverride?: { amount: number; detail: string } | undefined;
  }): Promise<IdleResource> {
    const pricing = options.savingsOverride
      ? { amount: options.savingsOverride.amount, basis: 'retail-price' as SavingsBasis, detail: options.savingsOverride.detail }
      : await this.resolveMonthlySavings(options.resource, options.fallbackMonthlySavings, options.priceQuery);
    const evidenceMetrics = options.evidenceMetrics ?? [];
    const confidence = this.resolveConfidence(pricing.basis, options.metrics.length, evidenceMetrics.length);

    const evidence: Evidence = {
      observationWindowDays: options.observationWindowDays,
      dataPoints: options.metrics.length,
      metrics: evidenceMetrics,
      savingsBasis: pricing.basis,
      savingsBasisDetail: pricing.detail,
      confidence,
      ...(pricing.basis === 'heuristic'
        ? { caveat: 'Preço de lista indisponível ou insuficiente para este recurso; valor aproximado por média de mercado.' }
        : {}),
    };

    return IdleResourceSchema.parse({
      resource: options.resource,
      reason: options.reason,
      idleScore: options.idleScore,
      estimatedMonthlySavings: pricing.amount,
      metrics: options.metrics,
      evidence,
    });
  }

  /**
   * A finding is only as trustworthy as the data behind it: a real price plus
   * observed metrics is high confidence, while a fallback price with no telemetry
   * is explicitly flagged as low.
   */
  private resolveConfidence(basis: SavingsBasis, dataPoints: number, evidenceCount: number): Confidence {
    if (basis === 'heuristic') {
      return dataPoints > 0 ? 'medium' : 'low';
    }

    // Configuration-based findings (an unattached disk) need no telemetry to be certain.
    if (dataPoints > 0 || evidenceCount > 0) {
      return 'high';
    }

    return 'medium';
  }

  /**
   * Resolves the monthly list price for the resource, falling back to the coarse
   * estimate when the SKU or region has no matching meter.
   */
  private async resolveMonthlySavings(
    resource: Resource,
    fallback: number,
    priceQuery?: PriceQuery,
  ): Promise<{ amount: number; basis: SavingsBasis; detail: string }> {
    const query = priceQuery ?? this.buildPriceQuery(resource);

    if (query) {
      const price = await this.pricingService.getMonthlyPrice(query);
      if (price) {
        return {
          amount: price.amount,
          basis: 'retail-price',
          detail: `Preço de lista Azure para ${price.meterName}${price.productName ? `, produto ${price.productName}` : ''} em ${price.region} (${price.currency}, ${price.unitOfMeasure}), início ${price.effectiveStartDate}, projetado para 730 horas/mês.`,
        };
      }
    }

    return {
      amount: fallback,
      basis: 'heuristic',
      detail: 'Estimativa média por tipo de recurso, usada quando o preço de lista não pôde ser consultado.',
    };
  }

  /**
   * Maps a resource to the Retail Prices catalog. Services whose cost depends on
   * consumption rather than on an allocated SKU are intentionally left out, since a
   * list price alone would not represent their real spend.
   */
  private buildPriceQuery(resource: Resource): PriceQuery | undefined {
    const region = resource.location;
    if (!region || region === 'global') {
      return undefined;
    }

    switch (resource.type.toLowerCase()) {
      case 'microsoft.network/publicipaddresses':
        return { serviceName: 'Virtual Network', region, meterNamePattern: this.publicIpMeterPattern(resource.sku) };
      default:
        // Managed disks are priced through buildDiskPriceQuery, which needs the disk
        // size. Load balancers have no per-instance meter in the retail catalog, so
        // they intentionally stay on the heuristic instead of borrowing a wrong meter.
        return undefined;
    }
  }

  private buildVmPriceQuery(resource: Resource, vm: ResourceLike): PriceQuery | undefined {
    const vmSize = readProperty<{ vmSize?: unknown }>(vm, 'hardwareProfile')?.vmSize;
    const osType = readProperty<{ osDisk?: { osType?: unknown } }>(vm, 'storageProfile')?.osDisk?.osType;
    const priority = readProperty<unknown>(vm, 'priority');
    const licenseType = readProperty<unknown>(vm, 'licenseType');
    if (
      !resource.location || resource.location.toLowerCase() === 'global' ||
      typeof vmSize !== 'string' || !vmSize.trim() ||
      typeof osType !== 'string' || !['windows', 'linux'].includes(osType.toLowerCase()) ||
      (priority !== undefined && (typeof priority !== 'string' || priority.toLowerCase() !== 'regular')) ||
      (licenseType !== undefined && licenseType !== '')
    ) {
      return undefined;
    }

    return {
      serviceName: 'Virtual Machines',
      region: resource.location,
      armSkuName: vmSize.trim(),
      productNamePattern: osType.toLowerCase() === 'windows' ? /\bwindows\b/i : /^(?!.*\bwindows\b).*$/i,
    };
  }

  /**
   * The retail catalog exposes one meter per public IP tier, plus a similarly named
   * meter for IP Prefixes that must not be picked up: charging an orphaned address at
   * prefix rates would overstate the saving.
   */
  private publicIpMeterPattern(sku: string): RegExp {
    return /standard/i.test(sku) ? /^Standard IPv4 .*Public IP$/i : /^Basic IPv4 .*Public IP$/i;
  }

  /**
   * App Service Plan tiers are not billed by the ARM SKU name used in the API
   * (which the retail catalog rarely populates for this service), but by a meter
   * whose name is the SKU code itself, sometimes with a space inserted before the
   * version suffix depending on the tier generation (e.g. "S1 App" vs "P1v4"). The
   * pattern below tolerates that inconsistency instead of enumerating every tier.
   */
  private buildAppServicePlanPriceQuery(resource: Resource, plan: ResourceLike): PriceQuery | undefined {
    const region = resource.location;
    const skuName = readSkuName(plan);
    if (!region || region === 'global' || !skuName) {
      return undefined;
    }

    const isLinux = readProperty<boolean>(plan, 'reserved') === true;
    const flexibleSku = skuName
      .trim()
      .split('')
      .map((char) => char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('\\s*');

    return {
      serviceName: 'Azure App Service',
      region,
      meterNamePattern: new RegExp(`^${flexibleSku}(\\s*App)?$`, 'i'),
      productNamePattern: isLinux ? /linux/i : /^(?!.*linux).*$/i,
    };
  }

  /**
   * Managed disks are not billed by their ARM SKU but by the performance tier that
   * Azure derives from the provisioned size, so the price of an orphaned disk can
   * only be resolved by mapping size plus family back to that tier (P10, E20, S30).
   */
  private buildDiskPriceQuery(resource: Resource, sizeGb: number, disk: ResourceLike): PriceQuery | undefined {
    const region = resource.location;
    if (!region || region.toLowerCase() === 'global' || !Number.isSafeInteger(sizeGb) || sizeGb <= 0) {
      return undefined;
    }

    const sku = resource.sku.toLowerCase();
    const skuMatch = /^(premium|standardssd|standard)_(lrs|zrs)$/.exec(sku);
    if (!skuMatch) {
      return undefined;
    }

    const family = skuMatch[1] === 'premium' ? 'P' : skuMatch[1] === 'standardssd' ? 'E' : 'S';
    const baseline = this.resolveDiskTier(family, sizeGb);
    const configuredTier = readProperty<unknown>(disk, 'tier');
    const bursting = readProperty<unknown>(disk, 'burstingEnabled');
    const maxShares = readProperty<unknown>(disk, 'maxShares');
    if (
      !baseline ||
      (bursting !== undefined && bursting !== false) ||
      (maxShares !== undefined && (typeof maxShares !== 'number' || !Number.isInteger(maxShares) || maxShares !== 1))
    ) {
      return undefined;
    }

    let tier = baseline;
    if (configuredTier !== undefined) {
      if (typeof configuredTier !== 'string') return undefined;
      tier = configuredTier.toUpperCase();
      const validTiers = ['P1', 'P2', 'P3', 'P4', 'P6', 'P10', 'P15', 'P20', 'P30', 'P40', 'P50', 'P60', 'P70', 'P80'];
      if (family === 'P') {
        const tierIndex = validTiers.indexOf(tier);
        if (tierIndex < validTiers.indexOf(baseline) || (tierIndex > 10 && sizeGb <= 4096)) return undefined;
      } else if (tier !== baseline) {
        return undefined;
      }
    }

    const productNamePattern = family === 'P' ? /^Premium SSD Managed Disks$/i
      : family === 'E' ? /^Standard SSD Managed Disks$/i : /^Standard HDD Managed Disks$/i;
    return {
      serviceName: 'Storage',
      region,
      meterName: `${tier} ${skuMatch[2]!.toUpperCase()} Disk`,
      productNamePattern,
    };
  }

  /**
   * Azure rounds a disk up to the next standard size, so a 700 GB disk is billed as
   * the 1024 GB tier. Sizes above the largest tier have no matching meter.
   */
  private resolveDiskTier(family: 'P' | 'E' | 'S', sizeGb: number): string | undefined {
    const tiers: { index: number; sizeGb: number }[] = [
      { index: 1, sizeGb: 4 },
      { index: 2, sizeGb: 8 },
      { index: 3, sizeGb: 16 },
      { index: 4, sizeGb: 32 },
      { index: 6, sizeGb: 64 },
      { index: 10, sizeGb: 128 },
      { index: 15, sizeGb: 256 },
      { index: 20, sizeGb: 512 },
      { index: 30, sizeGb: 1024 },
      { index: 40, sizeGb: 2048 },
      { index: 50, sizeGb: 4096 },
      { index: 60, sizeGb: 8192 },
      { index: 70, sizeGb: 16384 },
      { index: 80, sizeGb: 32767 },
    ];

    // Standard HDD has no tiers below S4, and its smallest billed size is 32 GB.
    const eligible = tiers.filter((tier) => (family === 'S' ? tier.index >= 4 : true));
    const match = eligible.find((tier) => sizeGb <= tier.sizeGb);

    return match ? `${family}${match.index}` : undefined;
  }

  private metricMax(metrics: ResourceMetric[]): number {
    return metrics.reduce((max, metric) => Math.max(max, metric.value), 0);
  }

  private metricAverage(metrics: ResourceMetric[]): number {
    if (metrics.length === 0) {
      return 0;
    }

    const total = metrics.reduce((sum, metric) => sum + metric.value, 0);
    return total / metrics.length;
  }

  private buildTimespan(days: number): string {
    const end = new Date();
    const start = new Date(end.getTime() - days * 24 * 60 * 60 * 1000);
    return `${start.toISOString()}/${end.toISOString()}`;
  }
}
