# Azure Cost Analyzer

[Português (Brasil)](./README.md) | [English](./README.en.md)

Investigue o que mudou na fatura Azure, confira as linhas que explicam a variação e identifique o que ainda precisa de validação. A CLI oferece investigação **offline de CSV FOCUS, sem login Azure**, além dos comandos existentes de análise do ambiente e relatórios.

## Comece sem credenciais: uma investigação reproduzível

Após instalar o projeto, execute:

```bash
cost-analyzer investigate --demo --output ./investigacao-demo.html
# Ou, no repositório após npm install:
node dist/cli/index.js investigate --demo --format json
```

O exemplo é **inteiramente sintético** e tem uma resposta verificável: a variação em BRL é **+830**, composta por +450 em VM, −20 em Storage, +100 por redução de um crédito e +300 em compra de reserva. Em USD, a variação é +2, apresentada separadamente. Compra antecipada não significa aumento de consumo; redução de crédito também aumenta a fatura sem exigir um recurso novo.

O HTML é estático e abre diretamente no navegador, sem servidor, JavaScript, chamadas ao Azure ou envio dos dados a terceiros. Não gera comandos de alteração de recursos.

### Investigue seus próprios arquivos FOCUS

Obtenha os CSVs de **custos e uso no formato FOCUS** via [exportações do Cost Management](https://learn.microsoft.com/azure/cost-management-billing/costs/tutorial-improved-exports). Inclua todos os arquivos/partições das duas competências, no mesmo escopo. O formato legado de custos reais/amortizados não é convertido automaticamente.

```bash
cost-analyzer investigate \
  --input ./agosto.csv \
  --input ./setembro-parte-1.csv \
  --input ./setembro-parte-2.csv \
  --baseline 2026-08 \
  --current 2026-09 \
  --output ./investigacao.html

# JSON para revisão automatizada ou reprodução de um caso
cost-analyzer investigate --input ./focus.csv \
  --baseline 2026-08 --current 2026-09 --format json > investigacao.json
```

**O que a investigação entrega:**

- Saldo base, atual e variação **por moeda**, com créditos e reembolsos preservados.
- Decomposição por serviço, recurso e categoria de cobrança, ordenada pelo movimento absoluto; são três visões do mesmo total, não economias somáveis.
- Evidência de cada grupo com arquivo, registro, linhas físicas e SHA-256 da fonte. Linhas com campos multilinha mantêm a localização correta.
- Cobranças sem `ResourceId` preservadas, moedas com apenas uma competência sinalizadas e conteúdo repetido explicitado, sem deduplicação silenciosa.
- Valores decimais exatos em strings no JSON, incluindo frações de centavo: não usa ponto flutuante para calcular saldos.
- **Comparação de escopo por moeda:** mostra contas e assinaturas identificadas em apenas um período, seus valores e linhas de origem; cobranças sem escopo completo são contabilizadas separadamente, sem sair dos totais.
- **Ponte da variação**: separa cobranças de uso, créditos, compras, impostos, ajustes e correções, com interpretação e linhas de evidência.
- **Quantidade versus custo unitário observado**: quando há dados homogêneos nos dois períodos, decompõe a cobrança de uso em efeito quantidade e efeito custo unitário médio observado; quando faltam dados, explica por que não conclui.

No exemplo sintético, os +450 da VM são decompostos em **+200 de efeito quantidade** (100 → 120 horas ao custo unitário médio da base) e **+250 de efeito custo unitário observado**. Isso é uma ponte aritmética, **não prova aumento de tarifa**: descontos, câmbio e composição também podem mudar o custo por unidade.

A decomposição usa `PricingQuantity` e `PricingUnit` e exige identificação de `ProviderName`, `BillingAccountId`, `SubAccountId`, `ResourceId`, `SkuId`, `x_SkuMeterId` e `PricingCategory`. Região, modelo de preço e compromisso (`CommitmentDiscountId`) não são misturados no mesmo grupo. Unidades ou medidores diferentes são separados. Quantidade ausente, inválida ou não positiva, uso com custo negativo, correções (`ChargeClass`) e grupos sem linhas nos dois períodos ficam **sem decomposição**, preservando integralmente a cobrança. Sem essas colunas, a investigação básica continua funcionando.

Fórmula: efeito quantidade = `custoBase × (quantidadeAtual − quantidadeBase) / quantidadeBase`; efeito custo unitário observado = `variação − efeitoQuantidade`. A divisão é truncada na 18ª casa decimal e o resíduo fica no segundo efeito, preservando a conciliação exata. Não há normalização por duração do mês; o efeito quantidade representa o volume total faturado.

**Contrato de entrada:** CSV UTF-8 separado por vírgulas, com aspas/aspas escapadas, BOM e CRLF aceitos. As colunas obrigatórias são `BillingPeriodStart`, `BillingPeriodEnd`, `BillingCurrency`, `BilledCost`, `ServiceName` e `ChargeCategory`. `ProviderName`, `BillingAccountId`, `SubAccountId`, `ResourceId` e `ResourceName` enriquecem a atribuição quando presentes; mantenha-as nos arquivos reais para não perder distinções de escopo. As demais colunas são aceitas, mas não copiadas para o resultado. Não é um validador completo de conformidade FOCUS. Consulte o [schema oficial](https://learn.microsoft.com/azure/cost-management-billing/dataset-schema/cost-usage-details-focus).

**Limites explícitos:** compara `BilledCost`, não custo amortizado (`EffectiveCost`). A competência é o mês de início de `BillingPeriodStart`, não o mês de consumo; não rateia ciclos nem normaliza períodos de durações diferentes. A presença de linhas não comprova exportação completa, fatura fechada ou escopos equivalentes. Ausência de cobrança não prova exclusão do recurso; variação não prova causalidade nem economia realizada. Não identifica mudança de tarifa ou câmbio; a decomposição de quantidade exige os campos adicionais descritos acima.

A comparação de escopo usa os valores exatos de `ProviderName`, `BillingAccountId` e `SubAccountId` por moeda. Identificadores ausentes impedem a comparação dessas linhas; diferenças de grafia também aparecem como escopos distintos. Um escopo observado nos dois períodos não comprova que todas as suas cobranças ou partições foram fornecidas.

Arquivos CSV descompactados são lidos incrementalmente, inclusive acima de 50 MiB. As evidências e o relatório ainda ficam em memória: há limite combinado de **250.000 linhas selecionadas** e **64 Mi de unidades UTF-16 nos campos dessas linhas**, além de 8 Mi de unidades UTF-16 por registro CSV. O consumo de memória e o tamanho do relatório crescem com as evidências; avalie a capacidade da máquina antes de processar grandes volumes. Os valores aceitam até 18 casas decimais e 30 dígitos inteiros, incluindo notação científica dentro desses limites. Entradas inválidas interrompem a investigação, sem descartar cobranças silenciosamente. Arquivos idênticos são rejeitados para evitar importação dupla; linhas repetidas são preservadas com aviso, pois podem ser legítimas. Linhas de outras competências são contabilizadas como excluídas do comparativo. O resultado é determinístico para os mesmos arquivos, ordem e competências.

Como referência, um teste local sintético com 120.000 linhas selecionadas e CSV de 55,6 MiB usou aproximadamente 652 MiB de memória residente no pico e gerou JSON de 115 MiB. Esses números variam conforme dados, formato e ambiente; não representam garantia de capacidade.

A investigação FOCUS separa linhas com `CommitmentDiscountId` e linhas indicativas de uso comprometido sem identificador. Isso mostra cobertura observada, mas não confirma utilização, vencimento, preço contratado ou caixa efetivamente liberada. No modo ao vivo, os relatórios continuam sem consultar cobertura/utilização desses contratos.

O HTML padrão é `azure-cost-investigation.html`; JSON vai para stdout quando `--output` não é informado. A gravação com `--output` **não sobrescreve arquivos existentes** e usa permissões `0600` em sistemas POSIX. Relatórios contêm identificadores e valores financeiros: revise-os antes de compartilhar. Para reportar problemas à comunidade, use o exemplo sintético ou um caso anonimizado, nunca sua fatura real.

## Funcionalidades

- **Fila de gasto observado no export HTML:** custos por serviço com centavos (e frações quando necessário), validação específica por serviço e todos os recursos retornados pela consulta de cobrança, mesmo sem achados de ociosidade. Mostra meses, responsável quando disponível e diferença não conciliada para o consolidado; não inventa preços para preencher lacunas nem trata gasto como economia.
- **Cobertura explícita:** falhas de detectores deixam a conclusão como análise parcial, tanto no terminal quanto no relatório. SQL usa CPU quando DTU não é suportado; falta de amostras não vira utilização zero. Ausência de achados não certifica eficiência.
- **Investigação offline FOCUS**: explica a composição da variação da fatura com valores exatos por moeda e rastreabilidade às linhas de origem; demonstração sem conta Azure
- Agregação via Azure Cost Management por serviço, grupo de recursos, localização ou tags
- Análise de tendência de custos, detecção de anomalias e previsão simples
- Detecção de recursos ociosos para VMs, App Services, **App Service Plans** (vazios ou subutilizados), Storage, SQL, discos, IPs públicos e load balancers
- **FinOps Decision Engine**: classifica cada recomendação por prontidão de execução (executável agora, validar antes, investigar, somente histórico) e separa a economia total em confirmada, provável e não confirmada
- **Recursos Envelhecidos e Sem Dono**: usa o Azure Resource Graph para confirmar a idade real de cada recurso (nunca estimada) e sinaliza os que têm mais de 180 dias, custo faturado real e nenhuma tag de responsável — risco de governança mesmo quando o recurso não está ocioso
- **Detector de Ambientes Não Produtivos Esquecidos**: identifica recursos de dev/test/homologação/staging (por nome ou tag de ambiente) com idade confirmada via Resource Graph e custo faturado real, para achar o que não é ocioso mas também não deveria mais existir
- **Anomalias de Custo com Causa Raiz**: além de detectar o mês fora do padrão estatístico, aponta qual serviço ou resource group foi o principal responsável pelo desvio, reaproveitando os mesmos dados de custo já buscados
- **Relatório de Governança de Tags**: cobertura de tags de responsável, ambiente e centro de custo nos recursos observados pelos detectores, com ranking por assinatura e resource group; não é inventário completo
- **Custos por tags atuais**: valores observados por recurso agrupados por aplicação/cliente/projeto no inventário disponível, com lacunas de cobertura explícitas
- **FinOps Maturity Score**: nota de 0 a 100 (com pesos fixos e documentados) que resume otimização de custos, tagging de responsável, tagging de ambiente/centro de custo e controle de recursos envelhecidos/esquecidos em um único indicador executivo
- **Playbooks seguros de remediação**: cada plano de remediação inclui análise de impacto, critério de sucesso e quando não executar a ação, além de pré-checagem, aplicação e rollback
- Recomendações de otimização priorizadas com pontuação heurística, risco e esforço. O campo legado `roi` é uma pontuação de prioridade, não ROI financeiro.
- **Sumário executivo automático** em linguagem natural, no topo do relatório
- **Plano de remediação executável**: comandos `az` prontos, com verificação prévia, rollback e trechos equivalentes em Terraform e Bicep, mais um script `apply-remediation.sh` que roda em modo simulação por padrão
- **Comparativo entre execuções** (cost diff): o que mudou desde o último relatório e qual service ou resource group causou a variação
- **Desperdício por responsável** (showback/chargeback): atribuição do desperdício via tags de owner/team/cost center, com indicador de cobertura de tags
- **Estimativas de economia**: usa preços da Retail Prices API quando disponíveis e indica quando recorre a valores heurísticos
- **Evidência auditável em cada achado**: janela de observação, número de pontos coletados, métricas usadas, origem do preço e nível de confiança
- **Scorecard inspirado no Well-Architected Framework** (pilar Cost Optimization): oito controles; nota e conceito somente quando todos podem ser avaliados
- **Custo da inação**: ao comparar relatórios, apresenta estimativas retrospectivas e projeções, não perdas comprovadas ou economia realizada
- **Cobertura de compromissos na investigação FOCUS**: separa linhas com `CommitmentDiscountId` das linhas indicativas de reserva/Savings Plan sem identificador, por moeda e período; não confirma utilização, vencimento, caixa liberada ou economia realizada
- **Dashboard local ou remoto controlado**: Express com Host allowlist, resposta `no-store`, cache TTL compartilhado e HTTP basic obrigatório para bind remoto
- Atualizações compatíveis de SDK Azure, OCLIF e ferramentas de teste; Node.js 22+ e lockfile reproduzível
- CI com Node.js 22 e 24, testes unitários/integração/E2E, npm audit e CodeQL
- Dashboard local em Express com análise, alertas de cobertura e detalhamento de custos
- TypeScript estrito, validação com Zod, logging com Winston, cobertura com Vitest, ESLint e Prettier

## Instalação

Há duas formas de executar o Azure Cost Analyzer, dependendo do seu cenário.
É necessário Node.js 22 ou superior.

### Opção 1 — Instalação padrão (uso recorrente)

Ideal para máquinas de desenvolvimento ou ambientes onde você vai rodar o CLI com frequência.

```bash
npm ci
npm run build
npm install -g .
```

### Opção 2 — Execução pontual via Azure Cloud Shell (sem instalar)

Ideal para uma análise rápida direto no Azure Cloud Shell, sem precisar clonar ou instalar nada permanentemente.

> **Importante:** use o Cloud Shell no modo **Bash** (não PowerShell) para rodar o comando abaixo. Este exemplo salva no diretório atual e funciona mesmo quando você inicia o Cloud Shell sem storage.

```bash
npx --yes github:leandrocastor/azure-cost-analyzer export \
  --period 3 \
  --output "./azure-cost-report.html"
```

O `npx` baixa o repositório, executa o build automaticamente (via script `prepare`) e roda o comando `export` uma única vez. Como o Cloud Shell já está autenticado (`az login` implícito), a análise usa a mesma identidade da sessão.

Se nenhuma assinatura for informada via `--subscription`, o comando `export` descobre automaticamente e analisa **todas as assinaturas habilitadas** às quais a identidade autenticada tem acesso no tenant, consolidando os custos, recursos ociosos e recomendações de todas elas em um único relatório. `AZURE_SUBSCRIPTION_ID` pode continuar definido para os comandos de assinatura única e não limita mais o `export`; use `--subscription` quando quiser restringir o relatório.

#### Cloud Shell com storage montado

Se o Cloud Shell estiver conectado ao storage, você também pode salvar o relatório no diretório persistente `clouddrive`:

```bash
npx --yes github:leandrocastor/azure-cost-analyzer export \
  --period 3 \
  --output "$HOME/clouddrive/azure-cost-report.html"
```

Sem storage, o relatório e o script de remediação opcional ficam no sistema de arquivos temporário da sessão. Segundo a [documentação oficial de sessões efêmeras](https://learn.microsoft.com/en-us/azure/cloud-shell/get-started/ephemeral), esses arquivos são apagados quando a sessão termina; baixe ou transfira o relatório antes de fechar/reiniciar o Cloud Shell se quiser guardá-lo. Com storage montado, o caminho `clouddrive` persiste entre sessões ([como o storage do Cloud Shell persiste arquivos](https://learn.microsoft.com/en-us/azure/cloud-shell/persisting-shell-storage)).

#### Cota de consultas do Cost Management (QPU)

A API de Cost Management do Azure cobra cada consulta em **QPU (Query Processing Units)**: aproximadamente **1 QPU por mês de dados solicitado**. Os limites são **por tenant**:

| Janela | Limite |
| --- | --- |
| 10 segundos | 12 QPU |
| 1 minuto | 60 QPU |
| 1 hora | 600 QPU |

Ou seja, 4 assinaturas com `--period 3` consomem 12 QPU e estouram a janela de 10 segundos. O comando **respeita essa cota automaticamente**, pausando entre as consultas e aguardando o tempo indicado pelo próprio Azure quando recebe um HTTP 429 — por isso execuções com muitas assinaturas podem levar alguns minutos. O spinner informa quando a espera é por cota.

Se preferir acelerar, reduza o `--period` ou limite as assinaturas com `--subscription`.

As consultas paginadas rejeitam páginas sem `columns` ou `rows`, estruturas inconsistentes e links de continuação inválidos. Nesse caso, o resultado parcial não é usado nem armazenado em cache; a exportação sinaliza as consultas indisponíveis. Uma página vazia válida contém `rows: []`.

Qualquer outro comando (`costs`, `detect`, `recommend`, `dashboard`) também pode ser executado da mesma forma, bastando trocar `export` pelo comando desejado — porém esses comandos exigem uma única assinatura (via `--subscription` ou `AZURE_SUBSCRIPTION_ID`).

## Configuração

Copie `.env.example` para `.env` e atualize os valores.

| Variável | Obrigatório | Padrão | Descrição |
| --- | --- | --- | --- |
| `AZURE_SUBSCRIPTION_ID` | Não | - | Subscription padrão para os comandos de assinatura única. O comando `export` analisa todas as assinaturas acessíveis, a menos que `--subscription` seja informado |
| `AZURE_TENANT_ID` | Somente service principal | - | Tenant do Microsoft Entra |
| `AZURE_CLIENT_ID` | Service principal ou managed identity opcional | - | Id do client/application |
| `AZURE_CLIENT_SECRET` | Somente service principal | - | Client secret |
| `AUTH_METHOD` | Não | `cli` | `cli`, `service-principal` ou `managed-identity` |
| `CACHE_TTL_MINUTES` | Não | `15` | TTL do cache em memória |
| `LOG_LEVEL` | Não | `info` | `error`, `warn`, `info` ou `debug` |
| `LOG_FORMAT` | Não | `auto` | `auto`, `json` ou `text` |
| `DASHBOARD_PORT` | Não | `3000` | Porta do servidor do dashboard |
| `DASHBOARD_HOST` | Não | `127.0.0.1` | Interface de bind. Bind remoto exige credenciais HTTP |
| `DASHBOARD_ALLOWED_HOSTS` | Não | `localhost,127.0.0.1,::1` | Lista CSV de Host headers aceitos |
| `DASHBOARD_USERNAME` | Não | - | Usuário HTTP basic. Configure junto com `DASHBOARD_PASSWORD` |
| `DASHBOARD_PASSWORD` | Não | - | Senha HTTP basic com pelo menos 16 caracteres |

## Uso

### 1. Comando costs

```bash
cost-analyzer costs --period 3 --group-by service --format table
```

Exemplo de saída:

```text
Period: 2026-01-01..2026-03-31
Total: $1105.00 USD
┌───────────────┬──────────┬─────────┐
│ Dimension     │ Name     │ Cost    │
├───────────────┼──────────┼─────────┤
│ Service       │ Compute  │ $205.00 │
│ Service       │ Storage  │ $130.00 │
│ Service       │ Database │ $770.00 │
└───────────────┴──────────┴─────────┘
```

### 2. Comando detect

```bash
cost-analyzer detect --resource-type all --threshold 75
```

### 3. Comando recommend

```bash
cost-analyzer recommend --min-savings 50 --max-risk medium --limit 10
```

### 4. Comando dashboard

```bash
cost-analyzer dashboard --port 3000 --open
```

Por padrão, o servidor usa `127.0.0.1` e permanece local. Para bind remoto, configure `DASHBOARD_HOST`, `DASHBOARD_ALLOWED_HOSTS`, `DASHBOARD_USERNAME` e `DASHBOARD_PASSWORD`; o servidor rejeita bind remoto sem as duas credenciais e protege assets e APIs com HTTP basic. Isso reduz exposição, mas não substitui TLS ou um proxy autenticado. Custos usam a moeda de faturamento; estimativas usam preços em USD. Detectores e consultas são cacheados por `CACHE_TTL_MINUTES` para evitar coleta Azure repetida.

APIs do dashboard:

- `GET /health`
- `GET /api/costs?period=3&groupBy=service`
- `GET /api/resources/idle`
- `GET /api/recommendations`
- `GET /api/summary`

### 5. Comando export

Gera um relatório HTML estático, com o mesmo visual do dashboard, mas sem precisar de um servidor rodando — ideal para Azure Cloud Shell ou para hospedar como site estático.

```bash
cost-analyzer export --period 3 --output ./azure-cost-report.html
```

O arquivo gerado já contém os dados incorporados (custos, recursos ociosos, recomendações, sumário executivo, desperdício por responsável e plano de remediação) e pode ser aberto diretamente no navegador ou hospedado em qualquer site estático (Azure Storage Static Website, App Service, etc.).

Sem `--subscription`, todas as assinaturas habilitadas visíveis à identidade autenticada são analisadas e consolidadas no relatório. Para restringir a uma única assinatura, use `--subscription <id>`.

#### Flags

| Flag | Descrição |
| --- | --- |
| `--period`, `-p` | Meses retroativos a analisar (1 a 12, padrão 1) |
| `--output`, `-o` | Caminho do arquivo HTML de saída |
| `--subscription`, `-s` | Restringe a análise a uma única assinatura |
| `--compare`, `-c` | Caminho de um relatório anterior (HTML ou JSON) para gerar o comparativo |
| `--owner-tags` | Tags usadas para atribuição e avaliação de responsável, separadas por vírgula |
| `--initiatives` | Manifesto JSON opcional de iniciativas aplicadas; exige `--business-metrics` |
| `--no-remediation` | Não gera o plano de remediação nem o script `apply-remediation.sh` |
| `--currency` | Moeda usada na consulta de preços de lista (padrão: a moeda de faturamento da assinatura) |

#### Plano de remediação

O HTML é criado com permissão `0600` em sistemas POSIX e não sobrescreve arquivos existentes. Junto ao HTML é gravado um `apply-remediation.sh` privado no mesmo diretório; se já existir, ele não será sobrescrito. O script **não altera nada por padrão**: roda em modo simulação e apenas imprime os comandos.

```bash
# 1. Revise o que seria executado
./apply-remediation.sh

# 2. Execute de verdade
APPLY=true ./apply-remediation.sh

# 3. Ou aplique em um único recurso
APPLY=true ONLY=vm-web01 ./apply-remediation.sh
```

Ações classificadas como risco alto e todas as exclusões/limpezas (`DELETE`, `CLEANUP`), mesmo de risco baixo, exigem que o operador digite `CONFIRMO`. Recusa, resposta vazia ou entrada encerrada **interrompem o script com código 1 antes da aplicação**, sem continuar para os próximos recursos. O modo simulação não pede confirmação.

**Exclusão não tem rollback automático.** O JSON gerado por `az resource show` registra apenas metadados; não é backup dos dados nem um template ARM restaurável. O plano exige backup real validado e IaC original para restauração manual e não oferece uma falsa recriação por deployment desse JSON. Confirmação não substitui aprovação do responsável, validação de dependências ou janela de manutenção.

#### Integridade e cobertura da análise online

- Consultas resumidas, por recurso, por tag e de histórico **buscam automaticamente todas as páginas** indicadas por `nextLink`, preservando o corpo da consulta e a autenticação do SDK. Cada requisição respeita a cota QPU e o tratamento de HTTP 429. Nenhum total ou cobertura é armazenado/publicado se uma página falhar. Links fora do endpoint/assinatura esperados, tokens repetidos ou colunas incompatíveis interrompem a consulta com erro explícito, evitando dados parciais e loops.
- Relatórios online consolidados com moedas diferentes são bloqueados, sem conversão implícita. Use `--subscription` para relatórios separados ou `investigate` para visão por moeda.
- Falhas de detectores individuais aparecem como **cobertura parcial** no relatório exportado, nos avisos de `detect`/`recommend` e em `warnings` de `/api/summary`. Os endpoints de listas preservam o formato e sinalizam o estado pelo cabeçalho `X-Analysis-Partial`; os achados válidos dos demais detectores são mantidos. Falta de achado não comprova falta de desperdício.

#### Comparativo entre execuções

Guarde os relatórios gerados e compare-os para ver a evolução do ambiente:

```bash
cost-analyzer export --period 3 --output ./relatorio-agosto.html
# ... um mês depois ...
cost-analyzer export --period 3 --output ./relatorio-setembro.html --compare ./relatorio-agosto.html
```

O relatório exibe a variação total, os maiores movimentos por service e resource group e os achados que surgiram ou deixaram de ser observados. A ausência de um achado não comprova sua resolução.

Para comparar, ambos os relatórios precisam registrar as mesmas assinaturas selecionadas, moeda igual e consultas de custo e detecção completas. Relatórios antigos sem esses metadados não são comparados; gere um novo relatório-base. Essa cobertura se refere às assinaturas selecionadas, não a todo o tenant. As janelas podem se sobrepor, ter durações distintas e incluir mês aberto: a diferença entre totais não é necessariamente uma tendência mensal nem uma relação causal. Percentuais não são calculados para base não positiva ou custo posterior negativo.

O **FinOps Value Ledger** compara custos entre meses fechados e integralmente consultados para achados não observados novamente. Exige linha de custo não negativo para cada unidade de cobrança nos dois períodos; ausência de linha não comprova custo zero. Relatórios antigos sem a nova evidência por unidade ficam não mensurados, mesmo com cobertura mensal. Uma redução observada não comprova resolução nem causalidade. O relatório espera sete dias após o fechamento do mês; mantenha `--period 3` para cobrir esses meses. Essa verificação consulta o Cost Management por recurso apenas para assinaturas com achados anteriores que já tenham evidência de custo e pode consumir QPU adicional.

#### Desperdício por responsável

O desperdício é atribuído ao responsável a partir das tags do recurso (`owner`, `team`, `costCenter`, entre outras, sem diferenciar maiúsculas de minúsculas). Quando não há tag, o resource group é usado como fronteira de responsabilidade. Para usar uma convenção própria:

```bash
cost-analyzer export --owner-tags responsavel,centro-de-custo
```

O relatório também mostra a cobertura de tags de responsável, que é o principal indicador de maturidade para viabilizar cobrança interna.

#### Preço real e evidência

Quando disponível, o preço para estimar cada achado é obtido na [Azure Retail Prices API](https://learn.microsoft.com/rest/api/cost-management/retail-prices/azure-retail-prices), que é pública, não exige autenticação e não consome a cota do tenant. Quando não é possível determinar o preço, a base heurística é identificada na evidência.

A consulta considera somente medidores com moeda e região correspondentes e unidades temporais simples (hora, dia ou mês), não preços por GB ou outras unidades de consumo. O limite é de cinco páginas por consulta: se houver mais resultados ou a resposta for inválida, nenhum preço parcial é usado e a estimativa recorre à base heurística. O preço de lista e a heurística são projeções, não economias confirmadas nem limites superiores garantidos.

A seleção usa a data de início mais recente não futura para cada combinação de medidor, produto e SKU; consultas individuais registram essa data na evidência. Datas ou identidades ausentes/inválidas, tarifas conflitantes ou com faixas de consumo não são usadas como preço fixo; quando não há preço elegível, aplica-se a heurística. A API não informa data final, portanto a seleção não comprova que a tarifa continua aplicável. O cache é revalidado na próxima data de início conhecida, mas não detecta preços novos publicados antes do fim do seu prazo de seis horas.

Para VMs, o preço de lista é filtrado pelo tamanho e pelo sistema operacional Windows ou Linux informado no disco do SO; o produto selecionado aparece na evidência. Sem tamanho ou SO reconhecido, ou com prioridade Spot/Low ou licenciamento especial informado, a estimativa é heurística. A seleção não valida a imagem, todas as licenças de software ou o contrato; confira esses dados antes de tomar decisões.

Para discos gerenciados, o preço de lista seleciona o produto correto e considera a camada de desempenho configurada no Premium SSD. Configurações compartilhadas ou com bursting sob demanda, tamanhos e camadas não reconhecidos usam heurística. Essa projeção cobre apenas o medidor de capacidade: operações, snapshots e eventual ausência de cobrança em discos vazios não são comprovados. Para VMs desalocadas, se algum disco referenciado faltar no inventário, a soma parcial não é apresentada como preço de lista.

Cada achado carrega a evidência que o sustenta:

| Campo | Significado |
| --- | --- |
| Janela de observação | Por quantos dias o recurso foi observado |
| Pontos coletados | Quantas amostras de métrica embasam a conclusão |
| Métricas | Os valores medidos, com unidade |
| Base do cálculo | `retail-price` (preço de lista) ou `heuristic` (média aproximada) |
| Confiança | `high`, `medium` ou `low` |

> Os valores são **preços de lista públicos**. Descontos de Enterprise Agreement, CSP, reservas e Savings Plans não são refletidos, então a economia real tende a ser menor do que a exibida. Quando a SKU ou a região não tem meter correspondente, o relatório cai para a média aproximada e marca o achado com base `heuristic` e confiança reduzida.

#### Precisão da detecção

Um relatório de FinOps só é útil se cada achado resistir ao contraditório do time de infraestrutura. Estas regras existem para eliminar falsos positivos:

| Situação | Como é tratada |
| --- | --- |
| Disco anexado a uma VM desligada | **Não** é órfão. O Azure marca esse disco como `Reserved`, e apenas `Unattached` é considerado órfão |
| VM desligada (`deallocated`) | Não é sugerida para desligar (o compute já custa zero). Discos referenciados são investigados com preço de lista ou heurística, sem confirmar cobrança ou economia futura |
| Recurso sem amostras de métrica | Ignorado. Uma série vazia significa "nunca medido" — recurso recém-criado, tier que não emite a métrica ou falta de Monitoring Reader — e não "ocioso". São exigidas ao menos 3 amostras |
| Public IP Basic dinâmico | Ignorado: não é cobrado |
| Load Balancer Basic | Ignorado: não é cobrado |
| App Service em tier Free, Shared, Dynamic ou FlexConsumption | Ignorado: não há custo fixo a economizar |
| App Service Plan com contador de apps (`numberOfSites`) desatualizado | Confirmado via listagem real de apps do plano antes de declarar órfão; nunca reportado só pelo contador |
| Banco `master` do Azure SQL | Ignorado: é um banco de sistema |
| Public IP associado a NAT Gateway ou Prefix | Não é órfão, mesmo sem `ipConfiguration` |

A economia exibida também é fiel: quando o preço de lista é resolvido, ele é usado **literalmente**, sem multiplicadores ou pisos artificiais que inflavam os valores.

#### App Service Plan como unidade real de cobrança

O App Service é cobrado pelo **plano** (reserva de instâncias de VM pelo tier e pela quantidade de workers), não pelo site individual. Isso significa que um plano pago sem nenhum aplicativo hospedado continua gerando custo total, e um plano cujos aplicativos estão todos ociosos desperdiça a reserva inteira — nenhum dos dois casos aparece analisando apenas os sites um a um.

| Situação no plano | Achado gerado | Ação recomendada |
| --- | --- | --- |
| Plano pago com 0 aplicativos hospedados | Órfão confirmado, alta confiança | Excluir o plano (reduzir o tier não eliminaria uma reserva sem uso) |
| Plano com aplicativos, mas CPU média do plano abaixo de 10% por 7 dias | Subutilização do plano | Reduzir o tier ou consolidar aplicativos em um plano menor |
| Plano em tier Free, Shared, Consumption ou Flex Consumption | Ignorado | Não há reserva fixa a economizar |

> **A contagem de aplicativos é sempre confirmada de forma independente.** O campo `numberOfSites` retornado pela listagem de planos do Azure é conhecido por ficar desatualizado ou zerado mesmo quando o plano tem aplicativos implantados. Por isso, antes de declarar um plano como órfão, o relatório consulta a lista real de apps vinculados ao plano (a mesma fonte usada pelo Portal do Azure). Se essa confirmação não puder ser feita (por exemplo, falta de permissão), o achado é **descartado**, nunca reportado com base em um dado que pode estar errado.

```bash
cost-analyzer detect --resource-type app-service-plan
```

#### Conciliação com o custo realmente faturado

A detecção de ociosidade usa utilização e preço de lista, uma **projeção**. A conciliação usa custos históricos observados no Cost Management, que podem ser atualizados posteriormente:

| Evidência de custo | O que o relatório faz |
| --- | --- |
| Custo positivo observado para todas as unidades no último mês completo | Limita a estimativa ao custo histórico observado; isso não confirma economia futura |
| Custo ausente, zero, residual ou ajuste negativo | Mantém a estimativa como **não confirmada**, sem presumir que o recurso seja gratuito ou que a cobrança tenha cessado |
| Consulta por recurso indisponível ou moeda divergente do resumo | Não usa o ledger para conciliação e registra aviso de cobertura parcial |

Quando a consulta por recurso não retorna linhas, ela não confirma moeda: `queryResourceCosts` retorna `currency: null`. Na exportação, somente nesse caso usa-se a moeda confirmada pelo resumo da mesma assinatura. Linhas sem `ResourceId` não são atribuídas a recursos, mas sua moeda observada ainda é validada; moedas divergentes não são convertidas nem substituídas. Essa mudança no tipo de retorno afeta integrações diretas com o serviço.

#### Base documental de cada recomendação

Uma sugestão plausível pode ser simplesmente errada para o modelo de cobrança do serviço. Toda recomendação carrega o modelo de cobrança, o motivo pelo qual a ação reduz a fatura e o link para a documentação oficial da Microsoft.

O exemplo mais importante é o **App Service**: agendar o desligamento fora do horário comercial **não gera economia**. A documentação afirma que planos continuam sendo cobrados porque seguem reservando as instâncias de VM configuradas ([Delete an App Service plan](https://learn.microsoft.com/azure/app-service/app-service-plan-manage#delete-an-app-service-plan)). A economia real vem de reduzir o tier do plano, consolidar aplicativos ou mover para o tier Free — e é isso que o script de remediação executa, agindo sobre o App Service Plan e não sobre o site.

| Serviço | Ação recomendada | Ação descartada |
| --- | --- | --- |
| Virtual Machines em uso | Reduzir o tamanho | — |
| Virtual Machines desalocadas | Remover VM e discos retidos | Desligar (a computação já não é cobrada) |
| Managed Disks | Excluir o disco | Desanexar (a cobrança é pelo tamanho provisionado) |
| Public IP | Excluir o endereço | Desassociar (a cobrança é por existir) |
| App Service | Reduzir o tier do plano ou consolidar | Agendar desligamento (o plano segue reservado) |
| Azure SQL | Reduzir o tier ou adotar Serverless | — |
| Storage | Migrar para camadas Cool/Archive | — |

#### Scorecard do Well-Architected Framework

O relatório apresenta oito controles heurísticos inspirados no pilar **Cost Optimization**; não substituem a avaliação oficial do Well-Architected Framework. A nota de 0 a 100 e o conceito só são atribuídos quando todos os controles têm evidências suficientes. Falhas de detecção, mês incompatível ou ausência de evidências deixam controles e nota como **não avaliados**; ausência de achados, por si só, não comprova cobertura nem eficiência. O JSON usa `null` para `score` e `grade` não avaliados.

#### Custo da inação

Com `--compare`, recomendações observadas novamente recebem uma estimativa retrospectiva e uma projeção para 12 meses. Esses valores não comprovam gasto evitável, e recomendações não observadas novamente não são consideradas resolvidas.

```bash
cost-analyzer export --period 1 --output ./relatorio-setembro.html --compare ./relatorio-agosto.html
```

#### FinOps Decision Engine

Nem toda recomendação técnica pode ser executada sem revisão, e nem toda economia estimada tem o mesmo nível de certeza. O Decision Engine cruza cada recomendação com sua evidência e a classifica em uma das quatro categorias, para que a área executiva saiba exatamente o que pode ser aplicado hoje e o que precisa de validação humana antes:

| Categoria | Significado |
| --- | --- |
| Executável agora | Triagem técnica de risco baixo com estimativa respaldada por custo observado, ou achado de configuração com alta confiança; ainda exige validação de contratos, dependências e aprovação |
| Validar antes | Risco alto, ou a ação depende de confirmação do time responsável pelo recurso |
| Investigar | Confiança baixa ou base heurística — a evidência não é suficiente para decidir sozinho |
| Somente histórico | O recurso já parou de gerar custo; não há economia futura a capturar, apenas o registro do que já foi desperdiçado |

A economia total também é dividida por status de confiabilidade — **respaldada por custo observado**, **provável** (preço de lista) e **não confirmada** (estimativa sem respaldo na fatura). Por compatibilidade, o JSON mantém o status `confirmada`; ele não comprova redução futura de pagamento.

#### Plano de Captura de Caixa — economia sem ilusões

O relatório agora separa a **estimativa bruta** do **teto condicional sem sobreposições** e mostra por que uma ação pode não reduzir o pagamento. Não é necessário mudar o comando:

```bash
npx --yes github:leandrocastor/azure-cost-analyzer export \
  --period 3 \
  --output "./azure-cost-report.html"
```

| Situação | Entrega |
| --- | --- |
| Dois aplicativos e seu App Service Plan recomendados para otimização | Usa o `serverFarmId` retornado pelo Azure para identificar a cobrança compartilhada; retém apenas uma alternativa no total |
| VM desalocada com discos cobrados | Consulta o custo dos IDs dos discos vinculados, não o custo histórico de computação da VM |
| Banco SQL com pool identificado | Usa o `elasticPoolId`; sem relação confirmada, não supõe que reduzir um banco libera a reserva compartilhada |
| Migração ou mudança de camada | Exige verificar custo no destino, transações, recuperação, exclusão antecipada e cobranças residuais antes de declarar benefício líquido |
| Reserva ou Savings Plan | Expõe a validação contratual necessária; não presume que reduzir consumo reduz um compromisso que continua sendo pago |

Cada ação inclui unidades de cobrança, recomendações sobrepostas, bloqueios, condições para capturar a oportunidade e critérios para verificar o resultado. O relatório agrupa sobreposições **transitivamente**, retendo a maior alternativa respaldada por custo em cada grupo; não soma ações sobre a mesma capacidade. Essa seleção é conservadora, não um otimizador de portfólio.

O valor retido é limitado ao custo das unidades de cobrança no último mês fechado com uma janela de sete dias para atualizações. Os sete dias não garantem fatura finalizada. Cobertura insuficiente, custo ausente, créditos negativos, modelo não suportado e moedas divergentes na mesma unidade ficam **não quantificados**. Moedas distintas são apresentadas separadamente.

**Limites desta primeira etapa:** não consulta cobertura/utilização/vencimento de reservas ou Savings Plans, não precifica automaticamente capacidade de destino e não mede custos de execução. Portanto, não quantifica caixa confirmado nem capacidade contratada liberada, e não escolhe um plano para atingir uma meta financeira. O dashboard ao vivo mostra condições e lacunas; a conciliação com mês fechado usa o relatório exportado. O `--compare` também evita somar duas vezes reduções observadas nas mesmas unidades de cobrança; sua medição continua sendo uma variação de custo, não prova causal ou benefício líquido de migração.

#### Recursos Envelhecidos e Sem Dono

Ociosidade não é o único risco de FinOps: um recurso pode estar em pleno uso, gerando custo real todo mês, e ainda assim ser um risco de governança se ninguém puder ser consultado antes de removê-lo, renovar um certificado ou reagir a um incidente. Essa análise usa o **Azure Resource Graph** para confirmar a idade real de criação de cada recurso — nunca uma estimativa — e cruza com o custo faturado real (Cost Management) e a ausência de qualquer tag de responsável (`owner`, `dono`, `responsavel`, entre outras variações comuns). Só é reportado o que atende aos três critérios ao mesmo tempo:

- Idade confirmada de mais de 180 dias (nunca assumida quando o Resource Graph não retorna a data de criação)
- Custo faturado real diferente de zero no período analisado
- Nenhuma tag de responsável presente no recurso

O relatório mostra o total de recursos com idade confirmada versus o total inspecionado, o custo mensal em risco e se o recurso também aparece na lista de ociosos — para deixar claro que "envelhecido e sem dono" é uma dimensão de risco independente de "ocioso".

#### Detector de Ambientes Não Produtivos Esquecidos

Um problema comum e caro em muitos ambientes: máquinas e serviços de dev/test/homologação/staging que ninguém mais usa mas continuam sendo cobrados mês após mês. A detecção casa o nome do recurso ou uma tag de ambiente (`environment`, `env`, `ambiente`, `stage`, entre variações comuns em PT/EN) contra uma lista conservadora de padrões conhecidos (`dev`, `test`, `hml`, `homolog`, `staging`, `qa`, `lab`, `poc`, `demo`, `sandbox`, `temp`, `old`, `legacy`, `backup`) e só reporta o recurso quando a idade é confirmada via Azure Resource Graph (nunca estimada) **e** o custo faturado real é maior que zero. Um recurso de teste recém-criado, ou um ambiente não produtivo já sem custo, nunca aparece aqui.

#### Anomalias de Custo com Causa Raiz

A análise de tendência já apontava quando um mês fugia do padrão estatístico da série (desvio-padrão), mas não dizia por quê. Agora, para cada mês anômalo, o relatório reaproveita a mesma quebra de custo por serviço e resource group já buscada no Cost Management — sem nenhuma chamada extra ao Azure — e mostra qual serviço ou resource group foi responsável pela maior parte do desvio, com o valor em excesso e o percentual do desvio total que ele representa.

#### Relatório de Governança de Tags

Esta análise mede tags de responsável, ambiente e centro de custo nos **recursos observados pelos detectores**, incluindo recursos não ociosos. Não é um inventário completo da assinatura: tipos não suportados e falhas de coleta podem ficar de fora. O ranking separa resource groups por assinatura; quando a assinatura não pode ser identificada, os recursos não são agrupados como se pertencessem ao mesmo escopo. `--owner-tags` configura as chaves de responsável também para governança e maturidade; valores vazios não contam como tags preenchidas.

#### Custos por tags atuais

Quando os detectores encontram tags de aplicação, cliente ou projeto (`app`, `customer`, `project`, entre outras), o relatório cruza **tags atuais** com linhas de custo por recurso no último mês fechado consultado. Isso não é custo por unidade de negócio, nem uma atribuição histórica por tag: a tag pode ter mudado desde a cobrança. Para custo por resultado com tags históricas, use `--business-metrics`.

O inventário é parcial e a consulta por recurso não inclui cobranças sem `ResourceId`. O relatório separa valores com ID fora do inventário, tags conflitantes e recursos sem linha de custo no mês; ausência de linha **não comprova custo zero**. Consultas falhas deixam a cobertura como parcial. Ajustes negativos são preservados; valores negativos entre recursos etiquetados impedem calcular percentuais de participação potencialmente enganosos. Os valores usam números de ponto flutuante, com arredondamento na apresentação; não substituem conciliação contábil. No JSON, custo ou participação sem observação aparecem como `null`; somente os 15 maiores grupos são exibidos, enquanto os totais consideram todos os grupos observados.

#### Eficiência de Custo por Resultado

O custo da infraestrutura faz sentido quando comparado ao que o negócio entregou. Com `--business-metrics`, o relatório cruza volume mensal de pedidos, requisições, clientes ativos ou outra unidade informada pelo cliente com o custo real agrupado historicamente pelo **Cost Management** ([API de consulta e dimensões por tag](https://learn.microsoft.com/en-us/rest/api/cost-management/query/usage?view=rest-cost-management-2023-11-01)), usando a tag e o valor presentes na fatura — não a tag atual do recurso aplicada retroativamente.

Crie um CSV com uma linha por mês, unidade de negócio e métrica:

```csv
period,tag_key,tag_value,unit,quantity
2026-07,app,checkout,pedidos,9000
2026-08,app,checkout,pedidos,10000
2026-09,app,checkout,pedidos,12000
2026-10,app,checkout,pedidos,13000
2026-07,app,billing,faturas,4600
2026-08,app,billing,faturas,4500
2026-09,app,billing,faturas,4400
2026-10,app,billing,faturas,4700
```

Rode o mesmo `export` com o arquivo de métricas. `--period 4` mantém dois meses fechados disponíveis mesmo quando a execução ocorre dentro da janela conservadora de sete dias:

```bash
npx --yes github:leandrocastor/azure-cost-analyzer export \
  --period 4 \
  --business-metrics "./business-metrics.csv" \
  --output "./azure-cost-report.html"
```

O novo painel mostra custo por pedido/unidade, crescimento da fatura versus crescimento do volume e o **gap de eficiência**: quanto o custo do mês excedeu a linha-base do custo unitário do mês anterior para o volume atual. É um sinal para investigar, **não** uma promessa de economia ou prova de causalidade. Meses ainda não fechados, ausência de custo da tag, volume zero, valores líquidos negativos e moedas diferentes ficam explícitos, nunca viram divisão ou comparação inválida.

O CSV deve conter exatamente `period` (`YYYY-MM`), `tag_key`, `tag_value`, `unit` e `quantity`; `quantity` deve ser número não negativo e cada combinação mês/tag/unidade deve ser única. Valores de tag são comparados exatamente; o volume precisa cobrir as mesmas assinaturas e o mesmo escopo de custos analisados. A janela de `--period` precisa incluir dois meses fechados consecutivos; o CLI rejeita janelas curtas em vez de gerar um relatório sem comparação. São feitas consultas adicionais do Cost Management por tag distinta e assinatura; é necessário ter permissão de leitura de custos em todas as assinaturas do relatório. A comparação usa `PreTaxCost` e só calcula custo unitário em meses fechados com uma janela conservadora de sete dias; impostos, câmbio e origem do volume não são inferidos. Sem `--business-metrics`, o comando e relatório existentes não mudam.

#### Ledger de Iniciativas FinOps

Para acompanhar o resultado depois de executar uma otimização, registre a mudança em um manifesto JSON. O ledger compara as unidades de cobrança declaradas antes e depois, inclui o custo que apareceu no destino e divide o total pelo volume operacional já informado em `--business-metrics`:

```json
{
  "initiatives": [
    {
      "id": "resize-checkout",
      "appliedMonth": "2026-07",
      "description": "Migração para capacidade ajustada",
      "recommendationId": "rec-42",
      "sourceResourceIds": [
        "/subscriptions/<subscription-id>/resourceGroups/rg-app/providers/Microsoft.Compute/virtualMachines/vm-old"
      ],
      "destinationResourceIds": [
        "/subscriptions/<subscription-id>/resourceGroups/rg-app/providers/Microsoft.Compute/virtualMachines/vm-new"
      ],
      "tagKey": "app",
      "tagValue": "checkout",
      "unit": "pedidos"
    }
  ]
}
```

Execute `export` com os mesmos dados mensais de negócio e o manifesto. A análise consulta custos mensais por recurso nas assinaturas citadas:

```bash
npx --yes github:leandrocastor/azure-cost-analyzer export \
  --period 6 \
  --business-metrics "./business-metrics.csv" \
  --initiatives "./finops-initiatives.json" \
  --output "./azure-cost-report.html"
```

O painel mostra custo e volume antes/depois, variação de custo por unidade, queda na origem, aumento no destino e redução líquida das unidades declaradas. `appliedMonth` é excluído da comparação: a linha de base é o último mês fechado anterior e a medição usa o mês fechado mais recente posterior. Use IDs de cobrança completos e inclua todas as unidades de origem/destino; o relatório não infere dependências nem custos indiretos. É necessária uma linha de custo para cada unidade em cada mês comparado; sem linha, mesmo para recurso novo ou encerrado, a comparação fica inconclusiva. Se cobertura, moeda, volume ou linha de base forem insuficientes, a iniciativa aparece sem conclusão mensurável. Uma melhora posterior é evidência observacional — sazonalidade e outras mudanças podem influenciar — e não prova causalidade nem redução garantida do pagamento.

O painel também inclui **Integridade da Evidência**: contagens explícitas de iniciativas comparáveis e inconclusivas, estados das métricas de negócio e cobertura mensal de Cost Management por assinatura. Abra o detalhamento para identificar qual período ou escopo está faltando. As contagens são evidências disponíveis, não uma nota de confiança; “mês coberto” confirma a consulta integral ao escopo e mês encerrado, não que um recurso teve cobrança.

#### FinOps Maturity Score

Uma nota única de 0 a 100 (com conceito de A a E) que resume, com pesos fixos e documentados, quatro dimensões já validadas no restante do relatório — nenhum número novo é criado, apenas uma média ponderada transparente:

Se alguma dimensão ou controle WAF estiver sem evidência suficiente, a nota de maturidade fica **não avaliada**. O indicador se refere somente ao inventário observado, não mede a maturidade de todo o ambiente.

| Dimensão | Peso | O que mede |
| --- | --- | --- |
| Otimização de custos (WAF) | 35% | Nota do Scorecard do Well-Architected Framework |
| Tagging de responsável (owner) | 25% | Percentual de recursos com tag de owner, via Relatório de Governança |
| Tagging de ambiente/centro de custo | 20% | Cobertura combinada de `environment` e `costCenter`, via Relatório de Governança |
| Controle de recursos envelhecidos/esquecidos | 20% | Proporção do inventário inspecionado que aparece como envelhecido/sem dono ou como ambiente não produtivo esquecido |

#### Playbooks seguros de remediação

Cada plano de remediação já trazia pré-checagem, comandos de aplicação e rollback, IaC equivalente em Terraform e Bicep. Agora também traz, para toda ação — não só as de risco alto — uma **análise de impacto** (o que muda no recurso e no que depende dele), o **critério de sucesso** (o que confirma que a ação funcionou, incluindo o lembrete de que a economia só é confirmada na fatura seguinte) e **quando não executar** (ex.: sem backup recente, sem confirmação explícita do time responsável, ou fora de uma janela de manutenção, para ações destrutivas).

## Roadmap

Próximos diferenciais planejados:

**Estado atual:** investigação FOCUS auditável, conciliação conservadora, dashboard com bind remoto protegido opcional, cache compartilhado, preços e vigências validados, cobertura de compromissos no FOCUS e dependências compatíveis estão implementados. Algumas melhorias ainda aguardam integração da PR #110 e validação com uma assinatura Azure real.

**Próximo marco recomendado:** inventário completo via Azure Resource Graph, coleta histórica contínua e autenticação Entra ID/RBAC. Em seguida: cobertura ao vivo de reservas/Savings Plans, simulador what-if e exportações operacionais em fila.

### Plataforma e arquitetura
- [ ] **Entra ID/OIDC e RBAC** — login corporativo, papéis por assinatura, segregação de tenants e trilha de auditoria
- [ ] **Dashboard multi-tenancy** — um único workspace para vários tenants, adequado a CSP/MSP e empresas com contas separadas
- [ ] **Cache distribuído e execução cluster-safe** — Redis/Cache para estado compartilhado, jobs concorrentes e implantação em várias réplicas
- [ ] **API versionada e OpenAPI** — contratos estáveis, SDK, webhooks e integrações CI/CD
- [ ] **Arquitetura orientada a filas** — coleta e exportações em segundo plano, circuit breakers, retries e limites por tenant

### Coleta e dados
- [ ] **Coleta contínua e snapshots históricos** — agenda periódica, retenção configurável e comparação temporal sem execução manual
- [ ] **Inventário completo via Azure Resource Graph** — cobertura além dos detectores atuais, com relacionamentos e permissões parciais explícitas
- [ ] **Change History e Azure Policy** — contexto de criação, mudança e conformidade para enriquecer causalidade e governança
- [ ] **Cobertura Kubernetes e Databricks** — correlacionar clusters, namespaces, pools, jobs e recursos Azure subjacentes
- [ ] **Relatório de compromissos ao vivo** — utilização e cobertura de Reservations/Savings Plans, vencimento, terminais e caixa efetivamente reduzida
- [ ] **Unificação com reserva de marketplace e contratos EA/CSP** — separar descontos, créditos, compras e termos negociados por contexto real

### Planejamento e execução
- [ ] **Simulador what-if** — resize, shutdown, migração, Spot, reserva e mudança de região com cenários conservador/base/agressivo
- [ ] **Análise de sensibilidade e payback** — intervalo de resultado, premissas visíveis e destino de capacidade
- [ ] **Custos residuais e custos de execução** — destinação, migração, tráfego, backups, data egress, licenças e encargos que permanecem após ações
- [ ] **GitHub Action de custo em Pull Request** — impacto estimado de mudanças de IaC antes do merge
- [ ] **Digest agendado no Teams e no Slack** — resumo periódico com histórico, anomalias e ações pendentes
- [ ] **MCP Server** — ferramentas para agentes de IA, como "por que o custo subiu?", com instalação local e controle de acesso

### Experiência e plataforma de dados
- [ ] **Dashboard moderno de drill-down** — filtros persistentes, comparativos, save views, exportação Excel/PDF e busca global
- [ ] **Parquet/SQLite/warehouse opcional** — consultas históricas eficientes sem carregar toda a evidência em memória
- [ ] **Streaming FOCUS e evidências externas** — processar volumes maiores com limites configuráveis e armazenamento incremental
- [ ] **Relatórios móveis e alertas** — push/email/Teams quando anomalias, coberturas incompletas ou limites forem atingidos

### Operação, observabilidade e segurança
- [ ] **OpenTelemetry** — métricas, tracing distribuído e correlação de logs por tenant, assinatura e operação
- [ ] **Health/readiness avançados** — dependências Azure, quota QPU, cache, fila e capacidade de arquivo
- [ ] **Secret vault e proteção de credenciais** — integração com Key Vault, Managed Identity e rotatividade
- [ ] **Supply-chain de software** — SBOM, assinatura de artefatos, provenance e política bloqueante de dependências
- [ ] **Container/SAST/DAST e auditoria formal** — scanner contínuo, pentest e evidência de conformidade
- [ ] **Modo sem escrita** — confirmações, pre-checks obrigatórios e auditoria completa para qualquer remediação

## Screenshot do dashboard

_Placeholder: adicione aqui uma screenshot do seu frontend conectado._

## Arquitetura

```text
+-------------------+       +-----------------------+
| cost-analyzer CLI |------>| Service Layer         |
| oclif dispatcher  |       | - AzureClientService  |
+-------------------+       | - CostAnalyzerService |
         |                  | - ResourceDetector    |
         |                  | - OptimizerService    |
         v                  +-----------+-----------+
+-------------------+                   |
| Express Dashboard |-------------------+
| /api + static UI  |                   |
+-------------------+                   v
                                 +-------------+
                                 | Azure APIs  |
                                 +-------------+
```

## Desenvolvimento

```bash
npm install
npm run lint
npm run test:coverage
npm run build
```

## Contribuindo

Veja [CONTRIBUTING.md](./CONTRIBUTING.md) para o fluxo de desenvolvimento, expectativas de testes e orientações de pull request.
