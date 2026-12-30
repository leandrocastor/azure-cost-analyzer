import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import path from 'node:path';

const SCALE = 10n ** 18n;
const MAX_RECORD_CHARACTERS = 8 * 1024 * 1024;
const MAX_SELECTED_CHARACTERS = 64 * 1024 * 1024;
const MAX_SELECTED_ROWS = 250_000;
const REQUIRED_COLUMNS = [
  'BillingPeriodStart',
  'BillingPeriodEnd',
  'BillingCurrency',
  'BilledCost',
  'ServiceName',
  'ChargeCategory',
] as const;

export type InvestigationInput = { name: string; content: string };
export type InvestigationEvidence = {
  id: string;
  sourceId: string;
  record: number;
  startLine: number;
  endLine: number;
  period: string;
  billingPeriodStart: string;
  billingPeriodEnd: string;
  currency: string;
  billedCost: string;
  providerName: string;
  billingAccountId: string;
  subAccountId: string;
  resourceId: string;
  resourceName: string;
  serviceName: string;
  chargeCategory: string;
  chargeClass: string;
  skuId: string;
  meterId: string;
  regionId: string;
  pricingCategory: string;
  commitmentDiscountId: string;
  pricingQuantity: string;
  pricingUnit: string;
};
export type UsageExplanation = {
  dimensions: Record<string, string>;
  baselineCost: string;
  currentCost: string;
  delta: string;
  evidence: InvestigationDriver['evidence'];
  status: 'decomposed' | 'insufficient-evidence';
  reason: string;
  baselineQuantity?: string;
  currentQuantity?: string;
  quantityEffect?: string;
  observedUnitCostEffect?: string;
};
export type InvestigationDriver = {
  dimensions: Record<string, string>;
  baselineCost: string;
  currentCost: string;
  delta: string;
  presence: 'both' | 'baseline-only' | 'current-only';
  evidence: { baseline: string[]; current: string[] };
};
export type CostInvestigation = {
  schemaVersion: 1;
  costBasis: 'BilledCost';
  periodBasis: 'BillingPeriodStart';
  baseline: string;
  current: string;
  sources: {
    id: string;
    name: string;
    sha256: string;
    rowCount: number;
    selectedRowCount: number;
  }[];
  currencies: {
    currency: string;
    baselineCost: string;
    currentCost: string;
    delta: string;
    hasBothPeriods: boolean;
    scopeCoverage: {
      identified: InvestigationDriver[];
      unidentified: {
        baselineCount: number;
        currentCount: number;
        baselineCost: string;
        currentCost: string;
        evidence: InvestigationDriver['evidence'];
      };
    };
    commitmentCoverage: {
      baselineIdentifiedRows: number;
      currentIdentifiedRows: number;
      baselineIdentifiedCost: string;
      currentIdentifiedCost: string;
      baselineUnidentifiedRows: number;
      currentUnidentifiedRows: number;
      baselineUnidentifiedCost: string;
      currentUnidentifiedCost: string;
      evidence: InvestigationDriver['evidence'];
    };
    billingBridge: {
      chargeCategory: string;
      chargeClass: string;
      baselineCost: string;
      currentCost: string;
      delta: string;
      interpretation: string;
      evidence: InvestigationDriver['evidence'];
    }[];
    usageExplanations: UsageExplanation[];
    breakdowns: Record<'service' | 'resource' | 'chargeCategory', InvestigationDriver[]>;
  }[];
  evidence: InvestigationEvidence[];
  warnings: string[];
  limitations: string[];
};

type CsvRecord = { fields: string[]; record: number; startLine: number; endLine: number };

class CsvParser {
  private fields: string[] = [];
  private field = '';
  private quoted = false;
  private quotePending = false;
  private closedQuote = false;
  private skipLf = false;
  private firstCharacter = true;
  private line = 1;
  private startLine = 1;
  private record = 0;
  private recordCharacters = 0;

  public *write(text: string): Generator<CsvRecord> {
    for (const character of text) {
      if (this.firstCharacter) {
        this.firstCharacter = false;
        if (character === '\uFEFF') continue;
      }
      if (this.skipLf) {
        this.skipLf = false;
        if (character === '\n') continue;
      }
      this.recordCharacters += character.length;
      if (this.recordCharacters > MAX_RECORD_CHARACTERS) {
        throw new Error(`CSV record starting at line ${this.startLine} exceeds 8 Mi characters.`);
      }
      if (this.quotePending) {
        this.quotePending = false;
        if (character === '"') {
          this.field += '"';
          continue;
        }
        this.quoted = false;
        this.closedQuote = true;
      }
      if (this.quoted) {
        if (character === '"') {
          this.quotePending = true;
        } else if (character === '\r' || character === '\n') {
          this.skipLf = character === '\r';
          this.field += '\n';
          this.line += 1;
        } else {
          this.field += character;
        }
      } else if (character === ',') {
        this.fields.push(this.field);
        this.field = '';
        this.closedQuote = false;
      } else if (character === '\r' || character === '\n') {
        this.skipLf = character === '\r';
        this.fields.push(this.field);
        if (this.fields.length !== 1 || this.fields[0]!.trim() !== '') {
          yield {
            fields: this.fields,
            record: ++this.record,
            startLine: this.startLine,
            endLine: this.line,
          };
        }
        this.fields = [];
        this.field = '';
        this.closedQuote = false;
        this.line += 1;
        this.startLine = this.line;
        this.recordCharacters = 0;
      } else if (character === '"' && this.field === '' && !this.closedQuote) {
        this.quoted = true;
      } else if (character === '"' || this.closedQuote) {
        throw new Error(`Malformed CSV quoting at line ${this.line}.`);
      } else {
        this.field += character;
      }
    }
  }

  public *finish(): Generator<CsvRecord> {
    if (this.quoted && !this.quotePending)
      throw new Error(`Unterminated CSV quote starting at line ${this.startLine}.`);
    if (this.quotePending) this.closedQuote = true;
    if (this.fields.length > 0 || this.field.trim() !== '' || this.closedQuote) {
      this.fields.push(this.field);
      yield {
        fields: this.fields,
        record: ++this.record,
        startLine: this.startLine,
        endLine: this.line,
      };
    }
  }
}

// Fixed-point arithmetic keeps refunds and sub-cent charges exactly reconcilable.
const parseAmount = (value: string): bigint => {
  const match = /^([+-]?)(\d+(?:\.\d*)?|\.\d+)(?:[eE]([+-]?\d{1,2}))?$/.exec(value);
  if (!match || value.length > 80) throw new Error('BilledCost must be a decimal number.');
  const [whole = '', fractional = ''] = match[2]!.split('.');
  let digits = whole + fractional;
  let decimals = fractional.length - Number(match[3] ?? 0);
  while (decimals > 18 && digits.endsWith('0')) {
    digits = digits.slice(0, -1);
    decimals -= 1;
  }
  if (decimals > 18 || digits.length - decimals > 30) {
    throw new Error('BilledCost supports at most 18 fractional and 30 integer digits.');
  }
  const amount = BigInt(digits || '0') * 10n ** BigInt(18 - decimals);
  return match[1] === '-' ? -amount : amount;
};

const amountText = (value: bigint): string => {
  const magnitude = value < 0n ? -value : value;
  const fractional = (magnitude % SCALE).toString().padStart(18, '0').replace(/0+$/, '');
  return `${value < 0n ? '-' : ''}${magnitude / SCALE}.${fractional.padEnd(2, '0')}`;
};

const parseDate = (value: string, field: string): string => {
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,7})?)?Z)?$/.test(value)) {
    throw new Error(`${field} must be an ISO UTC date.`);
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value.slice(0, 10)) {
    throw new Error(`${field} is not a valid date.`);
  }
  return date.toISOString();
};

type Dimension = 'service' | 'resource' | 'chargeCategory' | 'scope';
const dimensionsFor = (
  row: InvestigationEvidence,
  dimension: Dimension,
): Record<string, string> => {
  const common = { providerName: row.providerName, billingAccountId: row.billingAccountId };
  if (dimension === 'scope') return { ...common, subAccountId: row.subAccountId };
  if (dimension === 'service') return { ...common, serviceName: row.serviceName };
  if (dimension === 'chargeCategory') return { ...common, chargeCategory: row.chargeCategory };
  const resourceId = /^\/subscriptions\//i.test(row.resourceId)
    ? row.resourceId.toLowerCase()
    : row.resourceId;
  // Charges without a resource are retained, not assigned to a fictional resource.
  return resourceId
    ? { ...common, subAccountId: row.subAccountId, resourceId }
    : {
        ...common,
        subAccountId: row.subAccountId,
        resourceId: '',
        serviceName: row.serviceName,
        chargeCategory: row.chargeCategory,
      };
};

const buildDrivers = (
  rows: InvestigationEvidence[],
  dimension: Dimension,
  baseline: string,
): InvestigationDriver[] => {
  const groups = new Map<
    string,
    {
      dimensions: Record<string, string>;
      before: bigint;
      after: bigint;
      evidence: InvestigationDriver['evidence'];
    }
  >();
  for (const row of rows) {
    const dimensions = dimensionsFor(row, dimension);
    const key = JSON.stringify(dimensions);
    let group = groups.get(key);
    if (!group) {
      group = { dimensions, before: 0n, after: 0n, evidence: { baseline: [], current: [] } };
      groups.set(key, group);
    }
    if (row.period === baseline) {
      group.before += parseAmount(row.billedCost);
      group.evidence.baseline.push(row.id);
    } else {
      group.after += parseAmount(row.billedCost);
      group.evidence.current.push(row.id);
    }
  }
  return [...groups.values()]
    .sort((left, right) => {
      const a = left.after - left.before;
      const b = right.after - right.before;
      const absoluteA = a < 0n ? -a : a;
      const absoluteB = b < 0n ? -b : b;
      return absoluteA === absoluteB ? 0 : absoluteA > absoluteB ? -1 : 1;
    })
    .map((group): InvestigationDriver => ({
      dimensions: group.dimensions,
      baselineCost: amountText(group.before),
      currentCost: amountText(group.after),
      delta: amountText(group.after - group.before),
      presence:
        group.evidence.baseline.length === 0
          ? 'current-only'
          : group.evidence.current.length === 0
            ? 'baseline-only'
            : 'both',
      evidence: group.evidence,
    }));
};

const bridgeInterpretation = (category: string, chargeClass: string): string => {
  if (chargeClass === 'Correction')
    return 'Correção de cobrança: valide a competência original; não representa necessariamente consumo novo.';
  switch (category) {
    case 'Credit':
      return 'Variação de créditos. Um crédito menor pode aumentar o saldo sem aumento de consumo.';
    case 'Purchase':
      return 'Variação de compras. Confira frequência e contrato; não interprete automaticamente como crescimento de consumo.';
    case 'Tax':
      return 'Variação de impostos; confirme base e incidência na fatura.';
    case 'Adjustment':
      return 'Variação de ajustes financeiros; confira a descrição na fonte.';
    case 'Usage':
      return 'Variação de cobranças de uso. Quantidade, custo unitário observado e composição podem influenciar o saldo.';
    default:
      return 'Categoria preservada como informada: valide o significado na fonte antes de atribuir uma causa.';
  }
};

const billingBridge = (
  rows: InvestigationEvidence[],
  baseline: string,
): CostInvestigation['currencies'][number]['billingBridge'] => {
  const groups = new Map<string, InvestigationEvidence[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.chargeCategory, row.chargeClass]);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => {
    const sum = (period: 'baseline' | 'current'): bigint =>
      group
        .filter((row) => (row.period === baseline) === (period === 'baseline'))
        .reduce((total, row) => total + parseAmount(row.billedCost), 0n);
    const before = sum('baseline');
    const after = sum('current');
    return {
      chargeCategory: group[0]!.chargeCategory,
      chargeClass: group[0]!.chargeClass,
      baselineCost: amountText(before),
      currentCost: amountText(after),
      delta: amountText(after - before),
      interpretation: bridgeInterpretation(group[0]!.chargeCategory, group[0]!.chargeClass),
      evidence: {
        baseline: group.filter((row) => row.period === baseline).map((row) => row.id),
        current: group.filter((row) => row.period !== baseline).map((row) => row.id),
      },
    };
  });
};

const explainUsage = (rows: InvestigationEvidence[], baseline: string): UsageExplanation[] => {
  const groups = new Map<
    string,
    { dimensions: Record<string, string>; rows: InvestigationEvidence[] }
  >();
  for (const row of rows.filter((entry) => entry.chargeCategory === 'Usage')) {
    const dimensions = {
      ...dimensionsFor(row, 'resource'),
      serviceName: row.serviceName,
      skuId: row.skuId,
      meterId: row.meterId,
      regionId: row.regionId,
      pricingUnit: row.pricingUnit,
      pricingCategory: row.pricingCategory,
      commitmentDiscountId: row.commitmentDiscountId,
      chargeClass: row.chargeClass,
    };
    const key = JSON.stringify(dimensions);
    const group = groups.get(key) ?? { dimensions, rows: [] as InvestigationEvidence[] };
    group.rows.push(row);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ dimensions, rows: group }): UsageExplanation => {
    const before = group.filter((row) => row.period === baseline);
    const after = group.filter((row) => row.period !== baseline);
    const cost = (items: InvestigationEvidence[]): bigint =>
      items.reduce((total, row) => total + parseAmount(row.billedCost), 0n);
    const c0 = cost(before);
    const c1 = cost(after);
    const result: UsageExplanation = {
      dimensions,
      baselineCost: amountText(c0),
      currentCost: amountText(c1),
      delta: amountText(c1 - c0),
      evidence: { baseline: before.map((row) => row.id), current: after.map((row) => row.id) },
      status: 'insufficient-evidence',
      reason: '',
    };
    if (!before.length || !after.length) {
      return {
        ...result,
        reason:
          'Grupo presente em apenas um período; não presume criação, exclusão ou quantidade zero.',
      };
    }
    if (
      !dimensions.providerName ||
      !dimensions.billingAccountId ||
      !dimensions.subAccountId ||
      !dimensions.resourceId ||
      !dimensions.skuId ||
      !dimensions.meterId ||
      !dimensions.pricingUnit ||
      !dimensions.pricingCategory
    ) {
      return {
        ...result,
        reason:
          'Faltam identificadores de escopo, recurso, SKU, medidor, unidade ou modelo de preço para comparar quantidades homogêneas.',
      };
    }
    if (dimensions.chargeClass) {
      return {
        ...result,
        reason:
          'Cobrança com ChargeClass informado, como correção: efeitos de quantidade e custo unitário não são inferidos.',
      };
    }
    let quantities: bigint[];
    try {
      quantities = group.map((row) => parseAmount(row.pricingQuantity));
    } catch {
      return {
        ...result,
        reason:
          'PricingQuantity ausente ou inválida em uma ou mais linhas; a cobrança permanece no total.',
      };
    }
    if (
      quantities.some((quantity) => quantity <= 0n) ||
      group.some((row) => parseAmount(row.billedCost) < 0n)
    ) {
      return {
        ...result,
        reason:
          'Quantidades não positivas ou cobranças de uso negativas impedem uma decomposição confiável.',
      };
    }
    const quantity = (items: InvestigationEvidence[]): bigint =>
      items.reduce((total, row) => total + parseAmount(row.pricingQuantity), 0n);
    const q0 = quantity(before);
    const q1 = quantity(after);
    // Sequential bridge: hold the baseline blended cost per unit for the quantity
    // effect. Assign the remaining delta to observed unit cost, never to list price.
    const quantityEffect = (c0 * (q1 - q0)) / q0;
    return {
      ...result,
      status: 'decomposed',
      baselineQuantity: amountText(q0),
      currentQuantity: amountText(q1),
      quantityEffect: amountText(quantityEffect),
      observedUnitCostEffect: amountText(c1 - c0 - quantityEffect),
      reason:
        'Ponte aritmética, não causal: quantidade ao custo unitário médio da base; restante atribuído ao custo unitário observado, que pode refletir descontos, câmbio ou composição. Não comprova mudança de tarifa. Arredondamento abaixo de 10^-18 fica no restante.',
    };
  });
};

class InvestigationBuilder {
  private readonly evidence: InvestigationEvidence[] = [];
  private readonly warnings: string[] = [];
  private readonly hashes = new Set<string>();
  private readonly seenRows = new Set<string>();
  private readonly sources: CostInvestigation['sources'] = [];
  private duplicateRows = 0;
  private selectedCharacters = 0;

  public constructor(
    private readonly baseline: string,
    private readonly current: string,
  ) {
    const monthPattern = /^\d{4}-(0[1-9]|1[0-2])$/;
    if (!monthPattern.test(baseline) || !monthPattern.test(current) || baseline >= current) {
      throw new Error('Use YYYY-MM periods with --baseline earlier than --current.');
    }
  }

  public source(name: string): {
    accept: (record: CsvRecord) => void;
    finish: (sha256: string) => void;
  } {
    const id = `source-${this.sources.length + 1}`;
    let columns: string[] | undefined;
    let rowCount = 0;
    let selectedRowCount = 0;
    return {
      accept: (record): void => {
        if (!columns) {
          const headerColumns = record.fields.map((field) => field.trim());
          columns = headerColumns;
          if (new Set(headerColumns).size !== headerColumns.length)
            throw new Error('Duplicate CSV column names.');
          const missing = REQUIRED_COLUMNS.filter((column) => !headerColumns.includes(column));
          if (missing.length > 0) {
            throw new Error(
              `Missing FOCUS columns: ${missing.join(', ')}. Use a comma-separated CSV.`,
            );
          }
          return;
        }
        try {
          if (record.fields.length !== columns.length) {
            throw new Error(
              `Expected ${columns.length} columns, received ${record.fields.length}.`,
            );
          }
          const values = new Map(columns.map((column, i) => [column, record.fields[i]!.trim()]));
          const get = (column: string): string => values.get(column) ?? '';
          const billingPeriodStart = parseDate(get('BillingPeriodStart'), 'BillingPeriodStart');
          const billingPeriodEnd = parseDate(get('BillingPeriodEnd'), 'BillingPeriodEnd');
          if (billingPeriodEnd <= billingPeriodStart) {
            throw new Error('BillingPeriodEnd must be after BillingPeriodStart.');
          }
          const currency = get('BillingCurrency');
          if (!/^[A-Z]{3}$/.test(currency))
            throw new Error('BillingCurrency must be a 3-letter uppercase code.');
          const billedCost = amountText(parseAmount(get('BilledCost')));
          if (!get('ServiceName') || !get('ChargeCategory')) {
            throw new Error('ServiceName and ChargeCategory must not be empty.');
          }
          rowCount += 1;
          const period = billingPeriodStart.slice(0, 7);
          if (period !== this.baseline && period !== this.current) return;
          if (this.evidence.length >= MAX_SELECTED_ROWS) {
            throw new Error(
              `Selected rows exceed the ${MAX_SELECTED_ROWS.toLocaleString('en-US')} row in-memory evidence limit.`,
            );
          }
          this.selectedCharacters += record.fields.reduce((sum, field) => sum + field.length, 0);
          if (this.selectedCharacters > MAX_SELECTED_CHARACTERS) {
            throw new Error('Selected rows exceed the 64 Mi character in-memory evidence limit.');
          }
          const fingerprint = createHash('sha256')
            .update(JSON.stringify([...values].sort(([a], [b]) => (a === b ? 0 : a < b ? -1 : 1))))
            .digest('hex');
          if (this.seenRows.has(fingerprint)) this.duplicateRows += 1;
          this.seenRows.add(fingerprint);
          selectedRowCount += 1;
          this.evidence.push({
            id: `${id}-record-${record.record}`,
            sourceId: id,
            record: record.record,
            startLine: record.startLine,
            endLine: record.endLine,
            period,
            billingPeriodStart,
            billingPeriodEnd,
            currency,
            billedCost,
            providerName: get('ProviderName'),
            billingAccountId: get('BillingAccountId'),
            subAccountId: get('SubAccountId'),
            resourceId: get('ResourceId'),
            resourceName: get('ResourceName'),
            serviceName: get('ServiceName'),
            chargeCategory: get('ChargeCategory'),
            chargeClass: get('ChargeClass'),
            skuId: get('SkuId'),
            meterId: get('x_SkuMeterId'),
            regionId: get('RegionId'),
            pricingCategory: get('PricingCategory'),
            commitmentDiscountId: get('CommitmentDiscountId'),
            pricingQuantity: get('PricingQuantity'),
            pricingUnit: get('PricingUnit'),
          });
        } catch (error: unknown) {
          throw new Error(
            `Lines ${record.startLine}-${record.endLine}: ${error instanceof Error ? error.message : 'Invalid row'}`,
          );
        }
      },
      finish: (sha256): void => {
        if (!columns) throw new Error('CSV is empty.');
        if (this.hashes.has(sha256)) throw new Error(`Duplicate input file: ${name}.`);
        this.hashes.add(sha256);
        this.sources.push({ id, name, sha256, rowCount, selectedRowCount });
      },
    };
  }

  public finish(): CostInvestigation {
    const { baseline, current, evidence, warnings, sources, duplicateRows } = this;
    if (sources.length === 0) throw new Error('Provide at least one FOCUS CSV input.');
    for (const period of [baseline, current]) {
      if (!evidence.some((row) => row.period === period)) {
        throw new Error(`No rows for billing period ${period}; provide exports for both periods.`);
      }
    }
    if (duplicateRows > 0) {
      warnings.push(
        `${duplicateRows} linha(s) com conteúdo repetido: mantidas no total, pois podem ser cobranças legítimas. Verifique sobreposição dos arquivos.`,
      );
    }
    const excluded = sources.reduce(
      (sum, source) => sum + source.rowCount - source.selectedRowCount,
      0,
    );
    if (excluded > 0)
      warnings.push(
        `${excluded} linha(s) fora dos dois períodos selecionados foram excluídas do comparativo.`,
      );
    if (evidence.some((row) => !row.resourceId)) {
      warnings.push(
        'Há cobranças sem ResourceId: permanecem nos totais e nos grupos sem recurso identificado.',
      );
    }
    if (evidence.some((row) => !row.providerName || !row.billingAccountId || !row.subAccountId)) {
      warnings.push(
        'Há linhas sem provedor, conta ou assinatura identificados. Grupos com escopo não informado podem reunir cobranças distintas; confira as fontes antes de comparar.',
      );
    }
    const currencies = [...new Set(evidence.map((row) => row.currency))].sort().map((currency) => {
      const rows = evidence.filter((row) => row.currency === currency);
      const before = rows.filter((row) => row.period === baseline);
      const after = rows.filter((row) => row.period === current);
      const sum = (items: InvestigationEvidence[]): bigint =>
        items.reduce((total, row) => total + parseAmount(row.billedCost), 0n);
      const scopeIdentified = rows.filter(
        (row) => row.providerName && row.billingAccountId && row.subAccountId,
      );
      const scopeUnidentified = rows.filter(
        (row) => !row.providerName || !row.billingAccountId || !row.subAccountId,
      );
      const scopeUnidentifiedBefore = scopeUnidentified.filter((row) => row.period === baseline);
      const scopeUnidentifiedAfter = scopeUnidentified.filter((row) => row.period === current);
      const scopes = buildDrivers(scopeIdentified, 'scope', baseline);
      const hasBothPeriods = before.length > 0 && after.length > 0;
      if (!hasBothPeriods) {
        warnings.push(
          `${currency}: há linhas em apenas um período. Zero representa ausência no arquivo, não custo comprovadamente zerado.`,
        );
      }
      if (scopes.some((scope) => scope.presence !== 'both')) {
        warnings.push(
          `${currency}: há escopos identificados em apenas um período. Confira os arquivos e a abrangência antes de interpretar a variação; ausência de linhas não comprova custo zero.`,
        );
      }
      const commitmentRows = rows.filter((row) =>
        row.commitmentDiscountId ||
        /commitment|committed|reservation|savings|reserved/i.test(row.pricingCategory),
      );
      const identified = commitmentRows.filter((row) => row.commitmentDiscountId);
      const unidentified = commitmentRows.filter((row) => !row.commitmentDiscountId);
      const identifiedBefore = identified.filter((row) => row.period === baseline);
      const identifiedAfter = identified.filter((row) => row.period === current);
      const unidentifiedBefore = unidentified.filter((row) => row.period === baseline);
      const unidentifiedAfter = unidentified.filter((row) => row.period === current);
      if (unidentified.length > 0) {
        warnings.push(
          `${currency}: há ${unidentified.length} linha(s) indicativas de compromisso sem CommitmentDiscountId. Uso de reserva/Savings Plan e caixa liberada ficam não confirmados.`,
        );
      }
      return {
        currency,
        baselineCost: amountText(sum(before)),
        currentCost: amountText(sum(after)),
        delta: amountText(sum(after) - sum(before)),
        hasBothPeriods,
        scopeCoverage: {
          identified: scopes,
          unidentified: {
            baselineCount: scopeUnidentifiedBefore.length,
            currentCount: scopeUnidentifiedAfter.length,
            baselineCost: amountText(sum(scopeUnidentifiedBefore)),
            currentCost: amountText(sum(scopeUnidentifiedAfter)),
            evidence: {
              baseline: scopeUnidentifiedBefore.map((row) => row.id),
              current: scopeUnidentifiedAfter.map((row) => row.id),
            },
          },
        },
        commitmentCoverage: {
          baselineIdentifiedRows: identifiedBefore.length,
          currentIdentifiedRows: identifiedAfter.length,
          baselineIdentifiedCost: amountText(sum(identifiedBefore)),
          currentIdentifiedCost: amountText(sum(identifiedAfter)),
          baselineUnidentifiedRows: unidentifiedBefore.length,
          currentUnidentifiedRows: unidentifiedAfter.length,
          baselineUnidentifiedCost: amountText(sum(unidentifiedBefore)),
          currentUnidentifiedCost: amountText(sum(unidentifiedAfter)),
          evidence: {
            baseline: [...identifiedBefore, ...unidentifiedBefore].map((row) => row.id),
            current: [...identifiedAfter, ...unidentifiedAfter].map((row) => row.id),
          },
        },
        billingBridge: billingBridge(rows, baseline),
        usageExplanations: explainUsage(rows, baseline),
        breakdowns: {
          service: buildDrivers(rows, 'service', baseline),
          resource: buildDrivers(rows, 'resource', baseline),
          chargeCategory: buildDrivers(rows, 'chargeCategory', baseline),
        },
      };
    });
    return {
      schemaVersion: 1,
      costBasis: 'BilledCost',
      periodBasis: 'BillingPeriodStart',
      baseline,
      current,
      sources,
      currencies,
      evidence,
      warnings,
      limitations: [
        'Compara BilledCost, não EffectiveCost: inclui descontos e créditos informados, sem amortizar compras antecipadas.',
        'Competências são o mês de início de BillingPeriodStart, não o mês de consumo de ChargePeriodStart. Não há rateio nem normalização por duração.',
        'Somente os arquivos fornecidos são conciliados. Não se comprova completude, fechamento da fatura ou igualdade de escopo entre períodos.',
        'Presença em apenas um período não comprova criação ou exclusão de recurso. Queda de custo não comprova economia causada por uma ação.',
        'Serviço, recurso e categoria são visões alternativas do mesmo total: não devem ser somadas entre si. Moedas nunca são convertidas ou somadas.',
        'Atribui a variação às cobranças observadas; não infere causa técnica, mudança de tarifa, câmbio ou compromissos sem evidência adicional. A ponte quantidade/custo unitário é aritmética, não prova causalidade.',
        'CommitmentDiscountId identifica cobertura explícita no FOCUS, mas não comprova tipo, utilização, vencimento ou caixa liberada. Linhas indicativas sem ID ficam não confirmadas.',
      ],
    };
  }
}

export class CostInvestigationService {
  public analyze(
    inputs: InvestigationInput[],
    baseline: string,
    current: string,
  ): CostInvestigation {
    const builder = new InvestigationBuilder(baseline, current);
    for (const input of inputs) {
      const source = builder.source(input.name);
      const parser = new CsvParser();
      try {
        for (const record of parser.write(input.content)) source.accept(record);
        for (const record of parser.finish()) source.accept(record);
        source.finish(createHash('sha256').update(input.content).digest('hex'));
      } catch (error: unknown) {
        throw new Error(`${input.name}: ${error instanceof Error ? error.message : 'Invalid CSV'}`);
      }
    }
    return builder.finish();
  }

  public async analyzeFiles(
    inputs: string[],
    baseline: string,
    current: string,
  ): Promise<CostInvestigation> {
    const builder = new InvestigationBuilder(baseline, current);
    for (const input of inputs) {
      const name = path.basename(input);
      const source = builder.source(name);
      const parser = new CsvParser();
      const hash = createHash('sha256');
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      try {
        const handle = await open(input, 'r');
        try {
          if (!(await handle.stat()).isFile()) throw new Error('expected a regular CSV file.');
          for await (const chunk of handle.createReadStream({ autoClose: false })) {
            const bytes = chunk as Buffer;
            hash.update(bytes);
            for (const record of parser.write(decoder.decode(bytes, { stream: true }))) {
              source.accept(record);
            }
          }
          for (const record of parser.write(decoder.decode())) source.accept(record);
          for (const record of parser.finish()) source.accept(record);
          source.finish(hash.digest('hex'));
        } finally {
          await handle.close();
        }
      } catch (error: unknown) {
        throw new Error(`${name}: ${error instanceof Error ? error.message : 'Invalid CSV'}`);
      }
    }
    return builder.finish();
  }
}
