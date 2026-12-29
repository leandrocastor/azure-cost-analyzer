let idleData = [];
let recsData = [];
let billingCurrency = '';
let estimateCurrency = 'USD';

const escapeHtml = (value) => String(value).replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const money = (n, currency, digits) => {
  if (!Number.isFinite(n) || !/^[A-Za-z]{3}$/.test(currency)) return '—';
  return new Intl.NumberFormat('en-US', {
    style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits,
  }).format(n) + ' ' + currency.toUpperCase();
};
const fmt = (n, currency = estimateCurrency) => money(n, currency, 0);
const fmtFull = (n) => money(n, estimateCurrency, 2);

function setStatus(ok) {
  const dot = document.getElementById('status-dot');
  dot.className = ok ? 'ok' : 'err';
}

function showError(msg) {
  const el = document.getElementById('error-banner');
  el.textContent = 'Error: ' + msg;
  el.classList.add('visible');
}

function clearError() {
  document.getElementById('error-banner').classList.remove('visible');
}

async function fetchJSON(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(url + ' returned ' + res.status);
  return res.json();
}

function renderKPI(id, value, sub) {
  document.getElementById(id).textContent = value;
  const subEl = document.getElementById(id + '-sub');
  if (subEl && sub != null) subEl.textContent = sub;
}

function renderIdleTable() {
  const filter = document.getElementById('idle-filter').value.toLowerCase();
  const [sortField, sortDir] = document.getElementById('idle-sort').value.split('-');
  const container = document.getElementById('idle-table-container');

  let rows = idleData.filter(r => {
    const name = (r.resource?.name || '').toLowerCase();
    const rg = (r.resource?.resourceGroup || '').toLowerCase();
    return !filter || name.includes(filter) || rg.includes(filter);
  });

  rows.sort((a, b) => {
    const aVal = a[sortField] ?? 0;
    const bVal = b[sortField] ?? 0;
    return sortDir === 'asc' ? aVal - bVal : bVal - aVal;
  });

  if (!rows.length) {
    container.innerHTML = '<div class="empty">No idle resources found.</div>';
    return;
  }

  const thead = `<thead><tr>
    <th>Name</th><th>Type</th><th>Resource Group</th><th>Location</th>
    <th>Idle Score</th><th>Monthly Savings</th><th>Reason</th>
  </tr></thead>`;
  const tbody = rows.map(r => {
    const res = r.resource || {};
    const type = (res.type || '').split('/').pop() || '—';
    const score = Number.isFinite(r.idleScore) ? Math.min(100, Math.max(0, r.idleScore)) : 0;
    return `<tr>
      <td><strong>${escapeHtml(res.name || '—')}</strong></td>
      <td><span class="badge new">${escapeHtml(type)}</span></td>
      <td>${escapeHtml(res.resourceGroup || '—')}</td>
      <td>${escapeHtml(res.location || '—')}</td>
      <td>
        <div class="score-bar">
          <div class="score-bar-inner" style="width:${score}px;max-width:80px"></div>
          <span>${score}</span>
        </div>
      </td>
      <td style="color:var(--green)">${fmtFull(r.estimatedMonthlySavings)}</td>
      <td style="color:var(--muted);font-size:0.8rem">${escapeHtml(r.reason || '—')}</td>
    </tr>`;
  }).join('');
  container.innerHTML = '<table>' + thead + '<tbody>' + tbody + '</tbody></table>';
}

function renderRecs() {
  const container = document.getElementById('recs-container');
  if (!recsData.length) {
    container.innerHTML = '<div class="empty">No recommendations available.</div>';
    return;
  }
  const items = recsData.map(r => {
    const risk = ['low', 'medium', 'high'].includes(r.risk) ? r.risk : 'medium';
    const effort = ['low', 'medium', 'high'].includes(r.effort) ? r.effort : 'medium';
    return `<div class="rec-item">
      <div>
        <div class="rec-title">${escapeHtml(r.title || '—')}</div>
        <div class="rec-desc">${escapeHtml(r.description || '')}</div>
        <div class="rec-meta">
          <span class="badge ${risk}">Risk: ${risk}</span>
          <span class="badge ${effort}">Effort: ${effort}</span>
          <span class="badge new">${escapeHtml(r.actionType || '—')}</span>
          <span class="badge new">${escapeHtml(r.status || '—')}</span>
        </div>
      </div>
      <div class="rec-stats">
        <div class="rec-savings">${fmt(r.annualSavings)}/yr</div>
        <div class="rec-roi">Priority score: ${Number.isFinite(r.roi) ? r.roi.toFixed(1) : '—'}</div>
        <div style="font-size:0.75rem;color:var(--muted);margin-top:2px">${fmtFull(r.monthlySavings)}/mo</div>
      </div>
    </div>`;
  }).join('');
  container.innerHTML = '<div class="rec-list">' + items + '</div>';
}

function renderBarChart(containerId, data) {
  const container = document.getElementById(containerId);
  if (!data || !Object.keys(data).length) {
    container.innerHTML = '<div class="empty">No data.</div>';
    return;
  }
  const entries = Object.entries(data).sort((a, b) => b[1] - a[1]);
  const max = entries[0][1] || 1;
  const bars = entries.map(([label, value]) => {
    const pct = Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round((value / max) * 100))) : 0;
    return `<div class="bar-row">
      <div class="bar-label" title="${escapeHtml(label)}">${escapeHtml(label)}</div>
      <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
      <div class="bar-val">${fmt(value, billingCurrency)}</div>
    </div>`;
  }).join('');
  container.innerHTML = bars;
}

async function loadAll() {
  const btn = document.getElementById('refresh-btn');
  btn.disabled = true;
  clearError();

  try {
    const dashboard = await fetchJSON('/api/dashboard');
    const { costs, idleResources: idle, recommendations: recs } = dashboard;
    billingCurrency = costs.currency;
    estimateCurrency = dashboard.estimateCurrency;
    if (dashboard.warnings && dashboard.warnings.length) {
      showError('Partial analysis: ' + dashboard.warnings.join(' '));
    }

    renderKPI('kpi-cost', fmt(costs.totalAmount, billingCurrency), 'Month-to-date');
    renderKPI('kpi-idle', String(idle.length), 'Resources with low utilization');
    renderKPI('kpi-recs', String(recs.length), 'Optimization opportunities');
    renderKPI('kpi-savings', fmt(recs.reduce((sum, item) => sum + item.annualSavings, 0)), 'USD list-price estimate; may overlap and is not confirmed cash savings');
    const capture = dashboard.cashCapture;
    const captureBody = document.getElementById('cash-capture-body');
    captureBody.replaceChildren();
    const notice = document.createElement('p');
    notice.textContent = 'Payment reduction is not confirmed. Export a report to reconcile closed-month billing and inspect overlapping billing units.';
    captureBody.append(notice);
    if (capture) {
      for (const item of capture.items) {
        const details = document.createElement('details');
        const title = document.createElement('summary');
        title.textContent = item.resourceName + ' — ' + item.status;
        details.append(title);
        for (const text of [...item.blockers, ...item.captureConditions, ...item.verificationCriteria]) {
          const paragraph = document.createElement('p');
          paragraph.textContent = text;
          details.append(paragraph);
        }
        captureBody.append(details);
      }
    }

    idleData = idle;
    recsData = recs;
    renderIdleTable();
    renderRecs();

    const costsObj = costs || {};
    renderBarChart('chart-service', costsObj.byService);
    renderBarChart('chart-rg', costsObj.byResourceGroup);
    renderBarChart('chart-loc', dashboard.byLocation);

    setStatus(true);
    document.getElementById('last-updated').textContent = 'Updated ' + new Date().toLocaleTimeString();
  } catch (err) {
    setStatus(false);
    showError(err.message || 'Failed to load data');
  } finally {
    btn.disabled = false;
  }
}

document.getElementById('refresh-btn').addEventListener('click', loadAll);
document.getElementById('idle-filter').addEventListener('input', renderIdleTable);
document.getElementById('idle-sort').addEventListener('change', renderIdleTable);
loadAll();
