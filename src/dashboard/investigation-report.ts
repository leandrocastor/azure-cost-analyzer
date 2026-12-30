import type { CostInvestigation, InvestigationDriver } from '@/services/cost-investigation';

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const money = (currency: string, value: string): string => escapeHtml(`${currency} ${value}`);
const list = (items: string[]): string =>
  `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;

const driverLabel = (driver: InvestigationDriver): string =>
  Object.entries(driver.dimensions)
    .map(([key, value]) => `${key}: ${value || '(não informado)'}`)
    .join(' · ');

const evidenceLinks = (ids: string[]): string =>
  ids.map((id) => `<a href="#${escapeHtml(id)}">${escapeHtml(id)}</a>`).join(', ') || 'Sem linhas';

const renderDrivers = (drivers: InvestigationDriver[], currency: string): string =>
  `<div class="scroll" tabindex="0" role="region" aria-label="Tabela de comparação"><table>
    <thead><tr><th>Grupo observado</th><th>Base</th><th>Atual</th><th>Variação</th><th>Evidência</th></tr></thead>
    <tbody>${drivers
      .map(
        (driver) => `<tr>
      <td>${escapeHtml(driverLabel(driver))}${driver.presence === 'both' ? '' : `<br><strong>${driver.presence === 'current-only' ? 'Só no período atual' : 'Só na base'}; ausência não prova custo zero.</strong>`}</td>
      <td>${money(currency, driver.baselineCost)}</td>
      <td>${money(currency, driver.currentCost)}</td>
      <td>${money(currency, driver.delta)}</td>
      <td><details><summary>Linhas de origem</summary><p>Base: ${evidenceLinks(driver.evidence.baseline)}</p><p>Atual: ${evidenceLinks(driver.evidence.current)}</p></details></td>
    </tr>`,
      )
      .join('')}</tbody>
  </table></div>`;

export const generateInvestigationReport = (
  investigation: CostInvestigation,
  demo = false,
): string => {
  const overview = investigation.currencies
    .map(
      (result) => `<a class="overview-card" href="#currency-${escapeHtml(result.currency)}">
      <span class="eyebrow">${escapeHtml(result.currency)} · Variação observada</span>
      <strong>${money(result.currency, result.delta)}</strong>
      <span>Base ${money(result.currency, result.baselineCost)} → Atual ${money(result.currency, result.currentCost)}</span>
      <span class="${result.hasBothPeriods ? 'card-note' : 'card-warning'}">${result.hasBothPeriods ? 'Revise o escopo e as evidências antes de concluir' : 'Dados em apenas um período; comparação incompleta'}</span>
    </a>`,
    )
    .join('');
  const sections = investigation.currencies
    .map(
      (result) => `<section id="currency-${escapeHtml(result.currency)}">
    <h2>${escapeHtml(result.currency)} · Variação observada: ${money(result.currency, result.delta)}</h2>
    <p>Base (${escapeHtml(investigation.baseline)}): <strong>${money(result.currency, result.baselineCost)}</strong>
    → Atual (${escapeHtml(investigation.current)}): <strong>${money(result.currency, result.currentCost)}</strong>.</p>
    ${result.hasBothPeriods ? '' : '<p class="notice">Comparação incompleta: esta moeda tem linhas em apenas um período. O saldo não comprova aumento ou economia.</p>'}
    <p>O que mudou nas cobranças está abaixo. A causa técnica precisa de investigação adicional.</p>
    <h3>Os escopos observados são comparáveis?</h3>
    <p>Compara identificadores exatos de provedor, conta e assinatura nesta moeda. Escopos presentes em apenas um período devem ser verificados na exportação; isso não comprova criação, exclusão ou custo zero. Mesmo escopos presentes nos dois períodos não garantem que os arquivos estejam completos.</p>
    ${result.scopeCoverage.identified.length ? renderDrivers(result.scopeCoverage.identified, result.currency) : '<p>Nenhuma linha contém os três identificadores de escopo.</p>'}
    <details><summary>Linhas sem escopo completo</summary>
      <p>Base: ${result.scopeCoverage.unidentified.baselineCount} linha(s), ${money(result.currency, result.scopeCoverage.unidentified.baselineCost)}.
      Atual: ${result.scopeCoverage.unidentified.currentCount} linha(s), ${money(result.currency, result.scopeCoverage.unidentified.currentCost)}.</p>
      <p>Não é possível comparar essas linhas por escopo; elas continuam incluídas nos totais.</p>
      <p>Base: ${evidenceLinks(result.scopeCoverage.unidentified.evidence.baseline)}<br>Atual: ${evidenceLinks(result.scopeCoverage.unidentified.evidence.current)}</p>
    </details>
    <h3>Cobertura de reservas e Savings Plans</h3>
    <p>O FOCUS identifica compromissos pelo <code>CommitmentDiscountId</code>, mas não confirma tipo, utilização, vencimento, preço contratado ou caixa liberada.</p>
    <table><thead><tr><th>Estado</th><th>Base</th><th>Atual</th></tr></thead><tbody>
      <tr><td>Commitment ID identificado</td><td>${result.commitmentCoverage.baselineIdentifiedRows} linha(s), ${money(result.currency, result.commitmentCoverage.baselineIdentifiedCost)}</td><td>${result.commitmentCoverage.currentIdentifiedRows} linha(s), ${money(result.currency, result.commitmentCoverage.currentIdentifiedCost)}</td></tr>
      <tr><td>ID ausente, indicação de compromisso</td><td>${result.commitmentCoverage.baselineUnidentifiedRows} linha(s), ${money(result.currency, result.commitmentCoverage.baselineUnidentifiedCost)}</td><td>${result.commitmentCoverage.currentUnidentifiedRows} linha(s), ${money(result.currency, result.commitmentCoverage.currentUnidentifiedCost)}</td></tr>
    </tbody></table>
    <p>Linhas identificadas: ${evidenceLinks(result.commitmentCoverage.evidence.baseline)} na base; ${evidenceLinks(result.commitmentCoverage.evidence.current)} no período atual. Esta cobertura não equivale à utilização ou economia de compromisso.</p>
    <h3>De onde vem a variação?</h3>
    <p>Esta ponte separa uso, créditos, compras e correções sem assumir que toda alta é consumo.</p>
    <div class="scroll"><table><thead><tr><th>Tipo</th><th>Base</th><th>Atual</th><th>Variação</th><th>Interpretação e evidência</th></tr></thead><tbody>${result.billingBridge
      .map(
        (item) => `<tr>
      <td>${escapeHtml(item.chargeCategory)} ${escapeHtml(item.chargeClass)}</td>
      <td>${money(result.currency, item.baselineCost)}</td><td>${money(result.currency, item.currentCost)}</td><td>${money(result.currency, item.delta)}</td>
      <td>${escapeHtml(item.interpretation)}<details><summary>Conferir linhas</summary>Base: ${evidenceLinks(item.evidence.baseline)}<br>Atual: ${evidenceLinks(item.evidence.current)}</details></td>
    </tr>`,
      )
      .join('')}</tbody></table></div>
    <h3>Quantidade ou custo unitário observado?</h3>
    <p>Somente grupos com escopo, SKU, medidor e unidade identificados nos dois períodos são decompostos. Custo unitário observado não é tarifa: pode refletir descontos, câmbio ou composição. Os efeitos abaixo detalham apenas cobranças Usage; não devem ser somados novamente à ponte acima.</p>
    ${
      result.usageExplanations
        .map(
          (item) => `<details${item.status === 'decomposed' ? ' open' : ''}>
      <summary>${escapeHtml(
        Object.entries(item.dimensions)
          .map(([key, value]) => `${key}: ${value || '(não informado)'}`)
          .join(' · '),
      )} — ${money(result.currency, item.delta)}</summary>
      ${item.status === 'decomposed' ? `<p>Quantidade: ${escapeHtml(item.baselineQuantity!)} → ${escapeHtml(item.currentQuantity!)} ${escapeHtml(item.dimensions.pricingUnit!)}.</p><p>Efeito quantidade: <strong>${money(result.currency, item.quantityEffect!)}</strong>. Efeito custo unitário observado: <strong>${money(result.currency, item.observedUnitCostEffect!)}</strong>.</p>` : '<p><strong>Evidência insuficiente para separar os efeitos.</strong></p>'}
      <p>${escapeHtml(item.reason)}</p><p>Base: ${evidenceLinks(item.evidence.baseline)}<br>Atual: ${evidenceLinks(item.evidence.current)}</p>
    </details>`,
        )
        .join('') || '<p>Sem cobranças Usage neste recorte.</p>'
    }
    <details open><summary>Por serviço</summary>${renderDrivers(result.breakdowns.service, result.currency)}</details>
    <details><summary>Por recurso, incluindo cobranças sem ResourceId</summary>${renderDrivers(result.breakdowns.resource, result.currency)}</details>
    <details><summary>Por categoria de cobrança — uso, crédito, compra e outras</summary>${renderDrivers(result.breakdowns.chargeCategory, result.currency)}</details>
  </section>`,
    )
    .join('');
  const sourceRows = investigation.sources
    .map(
      (source) => `<tr>
    <td>${escapeHtml(source.id)}<br>${escapeHtml(source.name)}</td>
    <td><code>${escapeHtml(source.sha256)}</code></td>
    <td>${source.selectedRowCount} de ${source.rowCount}</td>
  </tr>`,
    )
    .join('');
  const evidenceRows = investigation.evidence
    .map(
      (row) => `<tr id="${escapeHtml(row.id)}">
    <td><strong>${escapeHtml(row.id)}</strong><br>Registro ${row.record}; linhas ${row.startLine}–${row.endLine}</td>
    <td>${escapeHtml(row.billingPeriodStart)}<br>até ${escapeHtml(row.billingPeriodEnd)} (exclusivo)</td>
    <td>${money(row.currency, row.billedCost)}</td>
    <td>${escapeHtml(row.serviceName)}<br>${escapeHtml(row.chargeCategory)}</td>
    <td>${escapeHtml(row.providerName || '(provedor não informado)')}<br>${escapeHtml(row.billingAccountId || '(conta não informada)')}<br>${escapeHtml(row.subAccountId || '(assinatura não informada)')}</td>
    <td>${escapeHtml(row.resourceName)}<br>${escapeHtml(row.resourceId || '(sem ResourceId)')}</td>
  </tr>`,
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <title>Investigação de fatura · Azure Cost Analyzer</title>
  <style>
    :root { color-scheme: dark; font-family: system-ui, sans-serif; background: #0a101d; color: #eef4ff; }
    * { box-sizing: border-box; }
    body { max-width: 1280px; margin: auto; padding: 2rem; line-height: 1.55; }
    h1 { font-size: clamp(2rem, 5vw, 3.25rem); line-height: 1.1; max-width: 18ch; margin: .5rem 0 1rem; }
    h2 { color: #b7e5ff; }
    h3 { margin-top: 2rem; }
    a { color: #a7ddff; }
    a:focus-visible, summary:focus-visible, .scroll:focus-visible { outline: 3px solid #7dd3fc; outline-offset: 3px; }
    header { padding: 1rem 0; }
    .eyebrow { color: #9ec7e2; font-size: .75rem; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; }
    .lede { max-width: 70ch; color: #bac9dc; }
    .period { display: inline-block; border: 1px solid #3c526b; border-radius: 999px; padding: .35rem .75rem; font-size: .85rem; }
    nav { display: flex; flex-wrap: wrap; gap: .75rem 1.25rem; margin: 1.5rem 0; }
    .overview { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 260px), 1fr)); gap: 1rem; }
    .overview-card { display: flex; flex-direction: column; gap: .35rem; padding: 1.25rem; background: #17273a; border: 1px solid #3e5a72; border-radius: 12px; color: #eef4ff; text-decoration: none; }
    .overview-card:hover { border-color: #7dd3fc; }
    .overview-card strong { font-size: 1.65rem; overflow-wrap: anywhere; }
    .overview-card span:not(.eyebrow) { font-size: .85rem; }
    .card-note { color: #c3d1e0; }
    .card-warning { color: #ffe294; font-weight: 700; }
    section { background: #111d2e; border: 1px solid #34465d; border-radius: 12px; margin: 1.5rem 0; padding: 1.5rem; scroll-margin-top: 1rem; }
    .notice { border-left: 4px solid #facc15; padding: 1rem; background: #263248; }
    .scroll { overflow-x: auto; }
    table { border-collapse: collapse; width: 100%; font-size: .85rem; }
    th, td { padding: .8rem; border-bottom: 1px solid #334155; text-align: left; vertical-align: top; overflow-wrap: anywhere; min-width: 100px; }
    th { color: #c1d1e5; }
    summary { cursor: pointer; font-weight: 600; padding: .75rem 0; }
    code { overflow-wrap: anywhere; }
    tr:target { background: #263248; outline: 2px solid #7dd3fc; }
    @media print { :root { color-scheme: light; background: white; color: black; } section, .notice, .overview-card { background: white; color: black; } h1, h2, a, .eyebrow, .lede, .card-note, .card-warning, th { color: black; } .overview-card { break-inside: avoid; } }
    @media (max-width: 640px) { body { padding: .75rem; } section { padding: .75rem; } }
  </style>
</head>
<body>
  <header><span class="eyebrow">Azure Cost Analyzer · Investigação FinOps</span>
    <h1>O que mudou na fatura?</h1>
    <p class="lede">Uma análise local e reproduzível de BilledCost, com caminhos diretos para escopo, variações e linhas de evidência.</p>
    <p class="period">Base ${escapeHtml(investigation.baseline)} → Atual ${escapeHtml(investigation.current)}</p>
    ${demo ? '<p class="notice"><strong>DEMONSTRAÇÃO — dados inteiramente sintéticos.</strong> BRL: +450 em VM, −20 em Storage, +100 por menor crédito e +300 em compra de reserva = +830. USD: +2, separado. Uma compra antecipada não é aumento de consumo.</p>' : ''}
    <p class="lede">Sem chamadas ao Azure, envio de dados, JavaScript ou comandos de remediação. Este arquivo pode conter identificadores e valores confidenciais; compartilhe apenas após revisão.</p>
  </header>
  <nav aria-label="Navegação do relatório"><a href="#overview">Visão geral</a><a href="#checks">Limitações</a><a href="#sources">Fontes</a><a href="#evidence">Evidências</a></nav>
  <main>
  <section id="overview"><h2>Visão geral por moeda</h2><p>Valores observados nos arquivos fornecidos, sem conversão ou soma entre moedas.</p><div class="overview">${overview}</div></section>
  ${investigation.warnings.length > 0 ? `<section class="notice"><h2>Limites da evidência fornecida</h2>${list(investigation.warnings)}</section>` : ''}
  ${sections}
  <section id="checks"><h2>O que verificar antes de concluir</h2>
    <p>Confira se os dois períodos incluem as mesmas contas, assinaturas e todos os arquivos/partições da exportação. Uma linha ausente pode ser dado faltante, não uma redução real.</p>
    <p>Comece pelos maiores movimentos em valor absoluto. Abra as linhas de origem e confira categoria, período, conta e recurso. Valide alterações técnicas, compromissos e créditos com os responsáveis antes de atribuir uma causa ou executar uma mudança.</p>
    ${list(investigation.limitations)}
  </section>
  <section id="sources"><h2>Fontes verificáveis</h2>
    <p>SHA-256 do conteúdo UTF-8 de cada arquivo; nenhuma linha inválida é descartada silenciosamente. Valores decimais exatos, sem soma entre moedas.</p>
    <div class="scroll"><table><thead><tr><th>Fonte</th><th>SHA-256</th><th>Linhas selecionadas</th></tr></thead><tbody>${sourceRows}</tbody></table></div>
  </section>
  <section id="evidence"><h2>Linhas de evidência</h2>
    <p>Localização física no CSV original, com cabeçalho contado na numeração. Campos não utilizados, como tags e contatos, não são copiados para este relatório.</p>
    <div class="scroll"><table><thead><tr><th>Origem</th><th>Período de faturamento</th><th>BilledCost</th><th>Cobrança</th><th>Escopo</th><th>Recurso</th></tr></thead><tbody>${evidenceRows}</tbody></table></div>
  </section>
  </main>
</body>
</html>`;
};
