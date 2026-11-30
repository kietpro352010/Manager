// ============================================================================
// ADMIN ANALYTICS (STATS PAGE) & PROXY VAULT CONTROLLER
// ============================================================================

let _adminStatsData = null;
let _adminStatsDays = 14;
let _adminStatsSeriesMode = 'all';
let _adminStatsSearchTimer = null;

let _proxyVaultList = [];
let _proxyVaultBots = [];
let _proxyVaultFilter = 'all';
let _proxyVaultSelectedIds = new Set();
let _proxyAssignTargetId = null;
let _proxyAssignSelectedBots = new Set();
let _proxyEditTargetId = null;

function syncFleetCardsAfterProxyMutation() {
  try {
    if (typeof lastHomeSig !== 'undefined') lastHomeSig = '';
    if (typeof refreshHome === 'function') void refreshHome();
    if (typeof selectedBotId !== 'undefined' && selectedBotId !== null) {
      if (typeof detailLastRevMap !== 'undefined' && detailLastRevMap?.delete) {
        detailLastRevMap.delete(selectedBotId);
      }
      if (typeof refreshDetail === 'function') void refreshDetail(true);
    }
  } catch (_) {}
}

function formatStatInt(n) {
  const num = Number(n || 0);
  return Number.isFinite(num) ? Math.trunc(num).toLocaleString('vi-VN') : '0';
}

function formatShortDateTimeVi(iso) {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  try {
    return new Date(ms).toLocaleString('vi-VN', {
      day: '2-digit', month: '2-digit', year: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false
    });
  } catch (_) {
    return new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
  }
}

function formatStatsDiscordLabel(acc) {
  const dId = String(acc?.discordUserId || '').trim();
  if (!dId) return '<span class="stats-muted-italic">Chưa liên kết</span>';
  const disp = String(acc?.discordDisplayName || '').trim();
  const uname = String(acc?.discordUsername || '').trim();
  const txt = (disp && uname)
    ? (disp + ' (@' + uname + ')')
    : (uname ? ('@' + uname) : (disp || ('ID: ' + dId)));
  return '<span class="discord-linked-pill" title="Discord ID: ' + escapeHtml(dId) + '">' + escapeHtml(txt) + '</span>';
}

function setAdminStatsRange(days) {
  const d = [7, 14, 30, 90].includes(Number(days)) ? Number(days) : 14;
  _adminStatsDays = d;
  [7, 14, 30, 90].forEach((val) => {
    const btn = document.getElementById('statsDays' + val);
    if (btn) {
      btn.classList.toggle('active', val === d);
      btn.setAttribute('aria-pressed', String(val === d));
    }
  });
  void refreshAdminStatsPage();
}
window.setAdminStatsRange = setAdminStatsRange;

function setAdminStatsSeries(mode) {
  _adminStatsSeriesMode = String(mode || 'all');
  const map = {
    all: 'statsSeriesAll',
    linkOk: 'statsSeriesLinkOk',
    linkTry: 'statsSeriesLinkTry',
    keys: 'statsSeriesKeys',
    users: 'statsSeriesUsers'
  };
  Object.keys(map).forEach((k) => {
    const btn = document.getElementById(map[k]);
    if (btn) {
      const on = k === _adminStatsSeriesMode;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', String(on));
    }
  });
  renderAdminStatsChart(_adminStatsData?.timeline || []);
}
window.setAdminStatsSeries = setAdminStatsSeries;

async function refreshAdminStatsPage() {
  if (!currentUser || currentUser.role !== 'admin') return;
  const tbody = document.getElementById('statsAccountTableBody');
  const chartWrap = document.getElementById('statsChartContainer');
  if (tbody && !_adminStatsData) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;padding:28px;color:var(--muted);">Đang tải dữ liệu thống kê...</td></tr>';
  }
  try {
    const res = await requestJson('/api/admin/stats?days=' + encodeURIComponent(String(_adminStatsDays)));
    if (!res.ok || !res.data?.ok) {
      throw new Error(res.data?.error || 'Không thể tải thống kê.');
    }
    _adminStatsData = res.data;
    renderAdminStatsSummary(res.data);
    renderAdminStatsChart(res.data.timeline || []);
    renderAdminStatsAccounts();
  } catch (err) {
    if (chartWrap) {
      chartWrap.innerHTML = '<div style="padding:28px;text-align:center;color:var(--red);">Không tải được biểu đồ: ' + escapeHtml(err.message) + '</div>';
    }
    if (tbody) {
      tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;padding:28px;color:var(--red);">' + escapeHtml(err.message) + '</td></tr>';
    }
  }
}
window.refreshAdminStatsPage = refreshAdminStatsPage;

function renderAdminStatsSummary(data) {
  const s = data?.summary || {};
  const l = s.link4m || {};
  const k = s.keys || {};
  const u = s.users || {};
  const b = s.bots || {};

  const setText = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };
  setText('statsGeneratedAt', 'Cập nhật lúc ' + formatShortDateTimeVi(data?.generatedAt) + ' (Múi giờ VN)');
  setText('statsKpiLinkCompleted', formatStatInt(l.totalCompleted));
  setText(
    'statsKpiLinkSub',
    'Hôm nay: ' + formatStatInt(l.todayCompleted) +
    (Number(l.vuotnhanhCompleted) > 0 || Number(l.link4mOnlyCompleted) > 0
      ? ' · Link4M: ' + formatStatInt(l.link4mOnlyCompleted) + ' · Vượt Nhanh: ' + formatStatInt(l.vuotnhanhCompleted)
      : '') +
    ' · Mở link: ' + formatStatInt(l.totalAttempts) +
    ' (' + (l.completionRate || 0) + '%) · +' + formatStatInt(l.totalHoursGranted) + 'h'
  );
  setText('statsKpiKeyRedemptions', formatStatInt(k.totalRedemptions));
  setText(
    'statsKpiKeySub',
    'Hôm nay: ' + formatStatInt(k.todayRedemptions) +
    ' · Tổng key: ' + formatStatInt(k.totalKeys) +
    ' · Còn trống: ' + formatStatInt(k.unusedKeys)
  );
  setText('statsKpiUsersTotal', formatStatInt(u.totalUsers));
  setText(
    'statsKpiUsersSub',
    'Hoạt động: ' + formatStatInt(u.activeUsers) +
    ' · Vĩnh viễn: ' + formatStatInt(u.lifetimeUsers) +
    ' · Hết hạn: ' + formatStatInt(u.expiredUsers) +
    ' · Thiết bị online: ' + formatStatInt(u.activeSessionsCount)
  );
  setText('statsKpiBotsOnline', formatStatInt(b.onlineBots) + ' / ' + formatStatInt(b.totalBots));
  setText(
    'statsKpiBotsSub',
    'Đã gán: ' + formatStatInt(b.assignedBots) +
    ' · Trống: ' + formatStatInt(b.unassignedBots) +
    ' · Bật Proxy: ' + formatStatInt(b.proxiedBots)
  );
}

function renderAdminStatsChart(timeline) {
  const wrap = document.getElementById('statsChartContainer');
  const tipEl = document.getElementById('statsChartTooltip');
  if (tipEl) tipEl.classList.add('hidden');
  if (!wrap) return;
  if (!Array.isArray(timeline) || timeline.length === 0) {
    wrap.innerHTML = '<div style="padding:36px;text-align:center;color:var(--muted);">Chưa có dữ liệu theo thời gian.</div>';
    return;
  }

  const allSeries = [
    { key: 'link4mCompleted', label: 'Vượt link thành công', color: '#34d399', filterKey: 'linkOk' },
    { key: 'link4mAttempts', label: 'Lượt mở link Link4M', color: '#38bdf8', filterKey: 'linkTry' },
    { key: 'keyRedemptions', label: 'Lượt nhập Key', color: '#fbbf24', filterKey: 'keys' },
    { key: 'newUsers', label: 'Tài khoản mới', color: '#a78bfa', filterKey: 'users' }
  ];
  const visibleSeries = _adminStatsSeriesMode === 'all'
    ? allSeries
    : allSeries.filter((s) => s.filterKey === _adminStatsSeriesMode);

  let maxVal = 1;
  timeline.forEach((pt) => {
    visibleSeries.forEach((s) => {
      const v = Number(pt[s.key] || 0);
      if (v > maxVal) maxVal = v;
    });
  });
  const ySteps = 4;
  const niceStep = Math.max(1, Math.ceil(maxVal / ySteps));
  const yMax = niceStep * ySteps;

  const W = 820;
  const H = 260;
  const padL = 42;
  const padR = 18;
  const padT = 16;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const count = timeline.length;
  const xStep = count > 1 ? (plotW / (count - 1)) : 0;

  let gridSvg = '';
  for (let i = 0; i <= ySteps; i++) {
    const val = i * niceStep;
    const y = (padT + plotH - (val / yMax) * plotH).toFixed(1);
    gridSvg += '<line x1="' + padL + '" y1="' + y + '" x2="' + (W - padR) + '" y2="' + y + '" stroke="var(--border)" stroke-dasharray="3 3" stroke-width="1"/>';
    gridSvg += '<text x="' + (padL - 8) + '" y="' + (Number(y) + 4) + '" text-anchor="end" fill="var(--muted)" font-size="10.5" style="font-variant-numeric:tabular-nums;">' + val + '</text>';
  }

  const labelEvery = count <= 14 ? 1 : (count <= 30 ? 3 : 7);
  let xLabelsSvg = '';
  timeline.forEach((pt, idx) => {
    const x = count > 1 ? (padL + idx * xStep) : (padL + plotW / 2);
    if (idx % labelEvery === 0 || idx === count - 1) {
      xLabelsSvg += '<text x="' + x.toFixed(1) + '" y="' + (H - 10) + '" text-anchor="middle" fill="var(--muted)" font-size="10.5" style="font-variant-numeric:tabular-nums;">' + escapeHtml(pt.shortLabel || pt.date) + '</text>';
    }
  });

  let seriesSvg = '';
  visibleSeries.forEach((ser) => {
    const coords = timeline.map((pt, idx) => {
      const x = count > 1 ? (padL + idx * xStep) : (padL + plotW / 2);
      const y = padT + plotH - (Math.max(0, Number(pt[ser.key] || 0)) / yMax) * plotH;
      return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)), v: Number(pt[ser.key] || 0) };
    });
    const polyPts = coords.map((c) => c.x + ',' + c.y).join(' ');
    if (coords.length > 1) {
      const areaPts = coords[0].x + ',' + (padT + plotH) + ' ' + polyPts + ' ' + coords[coords.length - 1].x + ',' + (padT + plotH);
      seriesSvg += '<polygon points="' + areaPts + '" fill="' + ser.color + '" fill-opacity="0.08"/>';
      seriesSvg += '<polyline fill="none" stroke="' + ser.color + '" stroke-width="2.25" stroke-linejoin="round" stroke-linecap="round" points="' + polyPts + '"/>';
    }
    coords.forEach((c) => {
      seriesSvg += '<circle cx="' + c.x + '" cy="' + c.y + '" r="' + (c.v > 0 ? 3.5 : 2) + '" fill="' + ser.color + '"/>';
    });
  });

  // Hover column hit targets
  const colW = Math.max(8, count > 1 ? xStep : plotW);
  let hoverColsSvg = '';
  timeline.forEach((pt, idx) => {
    const cx = count > 1 ? (padL + idx * xStep) : (padL + plotW / 2);
    const rx = Math.max(padL, cx - colW / 2).toFixed(1);
    const rw = Math.min(colW, W - padR - Number(rx)).toFixed(1);
    hoverColsSvg += '<rect x="' + rx + '" y="' + padT + '" width="' + rw + '" height="' + plotH + '" fill="transparent" data-stat-idx="' + idx + '" onclick="showStatsChartTooltip(' + idx + ')" style="cursor:crosshair;"/>';
  });

  const legendHtml = '<div class="stats-chart-legend">' +
    visibleSeries.map((s) => '<span class="stats-legend-item"><span class="stats-legend-dot" style="background:' + s.color + ';"></span>' + escapeHtml(s.label) + '</span>').join('') +
    '</div>';

  wrap.innerHTML = legendHtml +
    '<svg class="stats-svg-chart" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Biểu đồ thống kê theo thời gian">' +
      gridSvg + xLabelsSvg + seriesSvg + hoverColsSvg +
    '</svg>';

  if (!wrap._statsHoverBound && typeof wrap.addEventListener === 'function') {
    wrap._statsHoverBound = true;
    wrap.addEventListener('mouseover', (ev) => {
      const idxAttr = ev?.target?.getAttribute?.('data-stat-idx');
      if (idxAttr !== null && idxAttr !== undefined && idxAttr !== '') showStatsChartTooltip(Number(idxAttr));
    });
    wrap.addEventListener('mouseleave', () => { hideStatsChartTooltip(); });
  }
}

function showStatsChartTooltip(idx) {
  const tipEl = document.getElementById('statsChartTooltip');
  const list = _adminStatsData?.timeline || [];
  const pt = list[idx];
  if (!tipEl || !pt) return;
  tipEl.innerHTML = '<strong>Ngày ' + escapeHtml(pt.date) + '</strong>' +
    '<span>Vượt link thành công: <b>' + formatStatInt(pt.link4mCompleted) + '</b></span>' +
    '<span>Lượt mở Link4M: <b>' + formatStatInt(pt.link4mAttempts) + '</b></span>' +
    '<span>Lượt nhập Key: <b>' + formatStatInt(pt.keyRedemptions) + '</b></span>' +
    '<span>Tài khoản mới: <b>' + formatStatInt(pt.newUsers) + '</b></span>';
  tipEl.classList.remove('hidden');
}
window.showStatsChartTooltip = showStatsChartTooltip;

function hideStatsChartTooltip() {
  const tipEl = document.getElementById('statsChartTooltip');
  if (tipEl) tipEl.classList.add('hidden');
}
window.hideStatsChartTooltip = hideStatsChartTooltip;

function debounceStatsAccountFilter() {
  if (_adminStatsSearchTimer) clearTimeout(_adminStatsSearchTimer);
  _adminStatsSearchTimer = setTimeout(() => { renderAdminStatsAccounts(); }, 180);
}
window.debounceStatsAccountFilter = debounceStatsAccountFilter;

function getFilteredSortedStatsAccounts() {
  const rawList = Array.isArray(_adminStatsData?.accounts) ? _adminStatsData.accounts : [];
  const q = String(document.getElementById('statsAccountSearch')?.value || '').trim().toLowerCase();
  const statusFilter = String(document.getElementById('statsAccountStatusFilter')?.value || 'all').toLowerCase();
  const sortBy = String(document.getElementById('statsAccountSort')?.value || 'link4m_desc');

  const filtered = rawList.filter((acc) => {
    if (statusFilter === 'active' && acc.status !== 'active') return false;
    if (statusFilter === 'expired' && acc.status !== 'expired') return false;
    if (statusFilter === 'disabled' && acc.status !== 'disabled') return false;
    if (statusFilter === 'lifetime' && !acc.isPermanent) return false;
    if (statusFilter === 'online_session' && !(acc.activeSessions > 0)) return false;
    if (q) {
      const blob = [
        acc.username, acc.planName, acc.discordUserId, acc.discordUsername, acc.discordDisplayName,
        acc.lastLoginIp, ...(acc.assignedBotIds || [])
      ].join(' ').toLowerCase();
      if (!blob.includes(q)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    if (sortBy === 'keys_desc') return (b.keysRedeemed - a.keysRedeemed) || (b.link4mCompleted - a.link4mCompleted);
    if (sortBy === 'hours_desc') return (b.link4mHoursEarned - a.link4mHoursEarned) || (b.link4mCompleted - a.link4mCompleted);
    if (sortBy === 'sessions_desc') return (b.activeSessions - a.activeSessions) || (b.assignedBotCount - a.assignedBotCount);
    if (sortBy === 'login_desc') return (Date.parse(b.lastLoginAt || 0) || 0) - (Date.parse(a.lastLoginAt || 0) || 0);
    if (sortBy === 'bots_desc') return (b.assignedBotCount - a.assignedBotCount) || a.username.localeCompare(b.username);
    return (b.link4mCompleted - a.link4mCompleted) || (b.keysRedeemed - a.keysRedeemed) || a.username.localeCompare(b.username);
  });
  return filtered;
}

function renderAdminStatsAccounts() {
  const tbody = document.getElementById('statsAccountTableBody');
  const countLabel = document.getElementById('statsAccountCountLabel');
  if (!tbody) return;

  const list = getFilteredSortedStatsAccounts();
  if (countLabel) {
    const totalAll = (_adminStatsData?.accounts || []).length;
    countLabel.textContent = 'Hiển thị ' + list.length + ' / ' + totalAll + ' tài khoản';
  }
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;padding:30px;color:var(--muted);">Không có tài khoản nào khớp bộ lọc.</td></tr>';
    return;
  }

  tbody.innerHTML = list.map((acc) => {
    const stBadge = acc.status === 'disabled'
      ? '<span class="stats-pill is-red">Tạm khóa</span>'
      : (acc.isPermanent
        ? '<span class="stats-pill is-purple">Vĩnh viễn</span>'
        : (acc.status === 'expired'
          ? '<span class="stats-pill is-amber">Hết hạn</span>'
          : '<span class="stats-pill is-green">Hoạt động</span>'));

    const botIdsHtml = (acc.assignedBotIds && acc.assignedBotIds.length)
      ? acc.assignedBotIds.map((id) => '<span class="proxy-bot-chip">ID: ' + escapeHtml(id) + '</span>').join(' ')
      : '<span class="stats-muted-italic">Chưa gán</span>';

    const expStr = acc.isPermanent
      ? 'Không giới hạn'
      : (acc.expiresAt ? formatShortDateTimeVi(acc.expiresAt) : '—');

    const linkSub = 'Mở: ' + formatStatInt(acc.link4mAttempts) + ' · Hôm nay: ' + formatStatInt(acc.link4mToday) +
      (acc.link4mHoursEarned > 0 ? (' · +' + formatStatInt(acc.link4mHoursEarned) + 'h') : '');

    return '<tr>' +
      '<td>' +
        '<div style="font-weight:700;color:var(--text-primary);">' + escapeHtml(acc.username) + '</div>' +
        '<div style="margin-top:4px;">' + formatStatsDiscordLabel(acc) + '</div>' +
      '</td>' +
      '<td>' +
        '<div>' + stBadge + ' <span style="font-size:11.5px;color:var(--accent-text);font-weight:600;">' + escapeHtml(acc.planName) + '</span></div>' +
        '<div class="stats-cell-sub">Hạn: ' + escapeHtml(expStr) + '</div>' +
      '</td>' +
      '<td class="stats-num-cell">' +
        '<div style="font-weight:700;color:var(--green);">' + formatStatInt(acc.link4mCompleted) + ' thành công</div>' +
        '<div class="stats-cell-sub">' + escapeHtml(linkSub) + '</div>' +
      '</td>' +
      '<td class="stats-num-cell"><strong>' + formatStatInt(acc.keysRedeemed) + '</strong> lần</td>' +
      '<td>' + botIdsHtml + '</td>' +
      '<td class="stats-num-cell">' +
        '<div>' + (acc.activeSessions > 0 ? '<span class="stats-pill is-blue">' + formatStatInt(acc.activeSessions) + ' thiết bị</span>' : '<span class="stats-muted-italic">0 online</span>') + '</div>' +
        '<div class="stats-cell-sub">' + escapeHtml(acc.lastLoginIp || '—') + ' · ' + escapeHtml(formatShortDateTimeVi(acc.lastLoginAt)) + '</div>' +
      '</td>' +
      '<td style="text-align:right;white-space:nowrap;">' +
        '<button type="button" class="small" onclick="inspectStatsAccount(' + escapeHtml(JSON.stringify(acc.id)) + ')">Sửa User</button>' +
      '</td>' +
    '</tr>';
  }).join('');
}
window.renderAdminStatsAccounts = renderAdminStatsAccounts;

async function inspectStatsAccount(userId) {
  navigateTo('users');
  if (typeof refreshUserManagementPage === 'function') {
    try { await refreshUserManagementPage(); } catch (_) {}
  }
  if (typeof openEditUserModal === 'function') {
    openEditUserModal(userId);
  }
}
window.inspectStatsAccount = inspectStatsAccount;

function exportAdminStatsCsv() {
  const list = getFilteredSortedStatsAccounts();
  if (!list.length) {
    showToast('Chưa có dữ liệu tài khoản để xuất CSV.', 'warning');
    return;
  }
  const escCsv = (val) => {
    let s = String(val ?? '');
    if (/^[\s\r\n]*[=+\-@\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  };
  const header = ['Username', 'Discord', 'Discord ID', 'Trang thai', 'Goi', 'Han su dung', 'Link4M Thanh cong', 'Link4M Tong mo', 'Gio cong Link4M', 'Luot nhap Key', 'Bot IDs', 'Thiet bi online', 'IP cuoi', 'Dang nhap cuoi'];
  const rows = [header.map(escCsv).join(',')];
  list.forEach((a) => {
    const discordStr = (a.discordDisplayName && a.discordUsername) ? (a.discordDisplayName + ' (@' + a.discordUsername + ')') : (a.discordUsername || a.discordDisplayName || '');
    rows.push([
      a.username, discordStr, a.discordUserId || '', a.status, a.planName,
      a.isPermanent ? 'Vinh vien' : (a.expiresAt || ''),
      a.link4mCompleted, a.link4mAttempts, a.link4mHoursEarned, a.keysRedeemed,
      (a.assignedBotIds || []).join('; '), a.activeSessions, a.lastLoginIp || '', a.lastLoginAt || ''
    ].map(escCsv).join(','));
  });
  const blob = new Blob(['\uFEFF' + rows.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'kbot-thong-ke-tai-khoan.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
window.exportAdminStatsCsv = exportAdminStatsCsv;

// ============================================================================
// ADMIN PROXY VAULT CONTROLLER (#proxyManagementPage + #proxyAssignBotsModal)
// ============================================================================

async function refreshAdminProxiesPage() {
  if (!currentUser || currentUser.role !== 'admin') return;
  const tbody = document.getElementById('proxyVaultTableBody');
  if (tbody && !_proxyVaultList.length) {
    tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;padding:28px;color:var(--muted);">Đang tải kho Proxy...</td></tr>';
  }
  try {
    const res = await requestJson('/api/admin/proxies');
    if (!res.ok || !res.data?.ok) {
      throw new Error(res.data?.error || 'Không thể tải danh sách Proxy.');
    }
    _proxyVaultList = Array.isArray(res.data.proxies) ? res.data.proxies : [];
    _proxyVaultBots = Array.isArray(res.data.bots) ? res.data.bots : [];
    const validIds = new Set(_proxyVaultList.map((p) => p.id));
    for (const sid of [..._proxyVaultSelectedIds]) {
      if (!validIds.has(sid)) _proxyVaultSelectedIds.delete(sid);
    }
    renderProxyVaultStats();
    renderProxyVaultTable();
  } catch (err) {
    if (tbody) {
      tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;padding:28px;color:var(--red);">' + escapeHtml(err.message) + '</td></tr>';
    }
  }
}
window.refreshAdminProxiesPage = refreshAdminProxiesPage;

function renderProxyVaultStats() {
  const total = _proxyVaultList.length;
  const assigned = _proxyVaultList.filter((p) => Array.isArray(p.assignedBotIds) && p.assignedBotIds.length > 0).length;
  const unassigned = total - assigned;
  const proxiedBots = _proxyVaultBots.filter((b) => Boolean(b.currentProxyLabel)).length;
  const setText = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  setText('proxyStatTotal', formatStatInt(total));
  setText('proxyStatAssigned', formatStatInt(assigned));
  setText('proxyStatUnassigned', formatStatInt(unassigned));
  setText('proxyStatProxiedBots', formatStatInt(proxiedBots) + ' / ' + formatStatInt(_proxyVaultBots.length));
}

function handleProxyFileUpload(event) {
  const file = event?.target?.files?.[0];
  if (!file) return;
  const badge = document.getElementById('proxyFileNameBadge');
  if (badge) badge.textContent = file.name + ' (' + Math.max(1, Math.round(file.size / 1024)) + ' KB)';
  const reader = new FileReader();
  reader.onload = function() {
    const ta = document.getElementById('proxyBatchTextarea');
    if (ta) {
      const existing = String(ta.value || '').trim();
      const incoming = String(reader.result || '').trim();
      ta.value = existing ? (existing + '\n' + incoming) : incoming;
      updateProxyBatchPreview();
    }
  };
  reader.readAsText(file, 'utf-8');
}
window.handleProxyFileUpload = handleProxyFileUpload;

function updateProxyBatchPreview() {
  const ta = document.getElementById('proxyBatchTextarea');
  const prevEl = document.getElementById('proxyImportParsePreview');
  if (!ta || !prevEl) return;
  const lines = String(ta.value || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !l.startsWith('//'));
  prevEl.textContent = lines.length ? ('Phát hiện ' + lines.length + ' dòng Proxy sẵn sàng lưu') : 'Hỗ trợ .txt, .csv, .json hoặc dán trực tiếp nhiều dòng';
}
window.updateProxyBatchPreview = updateProxyBatchPreview;

async function submitImportProxiesToVault() {
  const ta = document.getElementById('proxyBatchTextarea');
  const noteInput = document.getElementById('proxyImportNoteInput');
  const btn = document.getElementById('proxyImportBtn');
  const rawText = String(ta?.value || '').trim();
  const note = String(noteInput?.value || '').trim();
  if (!rawText) {
    showToast('Vui lòng nhập hoặc tải file chứa ít nhất 1 Proxy!', 'warning');
    return;
  }
  if (btn) { btn.disabled = true; btn.textContent = 'Đang kiểm tra & lưu...'; }
  try {
    const res = await requestJson('/api/admin/proxies/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawText, note })
    });
    if (!res.ok || !res.data?.ok) {
      throw new Error(res.data?.error || 'Không thể nhập Proxy.');
    }
    showToast(res.data.message || 'Đã lưu Proxy vào kho!', 'success');
    if (ta) ta.value = '';
    if (noteInput) noteInput.value = '';
    const fileInput = document.getElementById('proxyFileUploadInput');
    if (fileInput) fileInput.value = '';
    const badge = document.getElementById('proxyFileNameBadge');
    if (badge) badge.textContent = 'Chưa chọn tệp';
    updateProxyBatchPreview();
    _proxyVaultList = Array.isArray(res.data.proxies) ? res.data.proxies : _proxyVaultList;
    _proxyVaultBots = Array.isArray(res.data.bots) ? res.data.bots : _proxyVaultBots;
    renderProxyVaultStats();
    renderProxyVaultTable();
    syncFleetCardsAfterProxyMutation();
  } catch (err) {
    showToast('Lỗi nhập Proxy: ' + err.message, 'error', 4500);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Lưu vào Kho Proxy'; }
  }
}
window.submitImportProxiesToVault = submitImportProxiesToVault;

function setProxyVaultFilter(filter) {
  _proxyVaultFilter = String(filter || 'all');
  const map = {
    all: 'proxyFilterAll',
    assigned: 'proxyFilterAssigned',
    unassigned: 'proxyFilterUnassigned',
    error: 'proxyFilterError'
  };
  Object.keys(map).forEach((k) => {
    const btn = document.getElementById(map[k]);
    if (btn) {
      btn.classList.toggle('active', k === _proxyVaultFilter);
      btn.setAttribute('aria-pressed', String(k === _proxyVaultFilter));
    }
  });
  renderProxyVaultTable();
}
window.setProxyVaultFilter = setProxyVaultFilter;

function getFilteredProxyVaultList() {
  const q = String(document.getElementById('proxyVaultSearchInput')?.value || '').trim().toLowerCase();
  return _proxyVaultList.filter((p) => {
    const assigned = Array.isArray(p.assignedBotIds) ? p.assignedBotIds : [];
    if (_proxyVaultFilter === 'assigned' && assigned.length === 0) return false;
    if (_proxyVaultFilter === 'unassigned' && assigned.length > 0) return false;
    if (_proxyVaultFilter === 'error' && p.lastTestOk !== false) return false;
    if (q) {
      const blob = [p.host, p.port, p.username, p.note, ...assigned].join(' ').toLowerCase();
      if (!blob.includes(q)) return false;
    }
    return true;
  });
}

function toggleSelectProxyRow(proxyId, checked) {
  if (checked) _proxyVaultSelectedIds.add(String(proxyId));
  else _proxyVaultSelectedIds.delete(String(proxyId));
  updateProxyBulkActionState();
}
window.toggleSelectProxyRow = toggleSelectProxyRow;

function toggleSelectAllProxies(checked) {
  const visible = getFilteredProxyVaultList();
  visible.forEach((p) => {
    if (checked) _proxyVaultSelectedIds.add(p.id);
    else _proxyVaultSelectedIds.delete(p.id);
  });
  renderProxyVaultTable();
}
window.toggleSelectAllProxies = toggleSelectAllProxies;

function updateProxyBulkActionState() {
  const delBtn = document.getElementById('proxyBulkDeleteBtn');
  if (delBtn) {
    delBtn.disabled = _proxyVaultSelectedIds.size === 0;
    delBtn.textContent = _proxyVaultSelectedIds.size ? ('Xóa đã chọn (' + _proxyVaultSelectedIds.size + ')') : 'Xóa đã chọn';
  }
}

function renderProxyVaultTable() {
  const tbody = document.getElementById('proxyVaultTableBody');
  if (!tbody) return;
  const list = getFilteredProxyVaultList();
  const selectAllEl = document.getElementById('proxySelectAllChk');
  if (selectAllEl) {
    selectAllEl.checked = list.length > 0 && list.every((p) => _proxyVaultSelectedIds.has(p.id));
  }
  updateProxyBulkActionState();

  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="6" style="text-align:center;padding:32px;color:var(--muted);">Chưa có Proxy nào phù hợp. Hãy dán danh sách hoặc nhập tệp .txt ở khung trên.</td></tr>';
    return;
  }

  tbody.innerHTML = list.map((p) => {
    const pidArg = escapeHtml(JSON.stringify(p.id));
    const isSel = _proxyVaultSelectedIds.has(p.id);
    const addr = p.host + ':' + p.port;
    const authBadge = p.username
      ? '<span class="proxy-auth-pill">User: ' + escapeHtml(p.username) + (p.hasPassword ? ' · ••••' : '') + '</span>'
      : '<span class="stats-muted-italic">Không cần user/pass</span>';
    let testHtml = '<span class="stats-muted-italic">Chưa kiểm tra</span>';
    if (p.lastTestOk === true) {
      testHtml = '<span class="stats-pill is-green">OK · ' + formatStatInt(p.lastLatencyMs || 0) + ' ms</span>';
    } else if (p.lastTestOk === false) {
      testHtml = '<span class="stats-pill is-red">Lỗi kết nối</span>';
    }
    const assignedIds = Array.isArray(p.assignedBotIds) ? p.assignedBotIds : [];
    const botsHtml = assignedIds.length
      ? assignedIds.map((bid) => '<span class="proxy-bot-chip">ID: ' + escapeHtml(bid) + '</span>').join(' ')
      : '<span class="stats-muted-italic">Chưa gán bot</span>';

    return '<tr>' +
      '<td style="width:36px;"><input type="checkbox" ' + (isSel ? 'checked' : '') + ' aria-label="Chọn proxy ' + escapeHtml(addr) + '" onchange="toggleSelectProxyRow(' + pidArg + ', this.checked)"></td>' +
      '<td>' +
        '<div style="font-family:var(--font-mono);font-weight:700;color:var(--text-primary);">' + escapeHtml(addr) + '</div>' +
        '<div style="margin-top:3px;">' + authBadge + '</div>' +
      '</td>' +
      '<td>' + (p.note ? escapeHtml(p.note) : '<span class="stats-muted-italic">—</span>') + '</td>' +
      '<td class="stats-num-cell">' + testHtml + '</td>' +
      '<td>' + botsHtml + '</td>' +
      '<td style="text-align:right;white-space:nowrap;">' +
        '<button type="button" class="small primary" onclick="openProxyAssignModal(' + pidArg + ')">Gán Bot (' + assignedIds.length + ')</button> ' +
        '<button type="button" class="small" onclick="openEditVaultProxyModal(' + pidArg + ')">Sửa</button> ' +
        '<button type="button" class="small" onclick="testVaultProxy(' + pidArg + ')">Test</button> ' +
        '<button type="button" class="small danger" onclick="deleteVaultProxy(' + pidArg + ')">Xóa</button>' +
      '</td>' +
    '</tr>';
  }).join('');
}
window.renderProxyVaultTable = renderProxyVaultTable;

async function testVaultProxy(proxyId) {
  try {
    showToast('Đang kiểm tra kết nối Proxy...', 'info', 2000);
    const res = await requestJson('/api/admin/proxies/' + encodeURIComponent(proxyId) + '/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    if (res.data?.proxy) {
      const idx = _proxyVaultList.findIndex((x) => x.id === proxyId);
      if (idx !== -1) _proxyVaultList[idx] = res.data.proxy;
    }
    renderProxyVaultTable();
    if (res.ok && res.data?.ok) showToast(res.data.message || 'Proxy kết nối tốt!', 'success');
    else showToast(res.data?.message || res.data?.error || 'Proxy lỗi kết nối.', 'warning');
  } catch (err) {
    showToast('Lỗi test Proxy: ' + err.message, 'error');
  }
}
window.testVaultProxy = testVaultProxy;

async function testAllVaultProxies() {
  if (!_proxyVaultList.length) return;
  const btn = document.getElementById('proxyTestAllBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Đang kiểm tra...'; }
  try {
    for (const p of [..._proxyVaultList]) {
      await requestJson('/api/admin/proxies/' + encodeURIComponent(p.id) + '/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      }).catch(() => null);
    }
    await refreshAdminProxiesPage();
    showToast('Đã kiểm tra xong toàn bộ Proxy trong kho.', 'success');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Kiểm tra tất cả'; }
  }
}
window.testAllVaultProxies = testAllVaultProxies;

async function deleteVaultProxy(proxyId) {
  try {
    const res = await requestJson('/api/admin/proxies/' + encodeURIComponent(proxyId), { method: 'DELETE' });
    if (!res.ok) throw new Error(res.data?.error || 'Không thể xóa Proxy.');
    _proxyVaultSelectedIds.delete(proxyId);
    _proxyVaultList = Array.isArray(res.data?.proxies) ? res.data.proxies : _proxyVaultList.filter((x) => x.id !== proxyId);
    _proxyVaultBots = Array.isArray(res.data?.bots) ? res.data.bots : _proxyVaultBots;
    renderProxyVaultStats();
    renderProxyVaultTable();
    syncFleetCardsAfterProxyMutation();
    showToast(res.data?.message || 'Đã xóa Proxy.', 'success');
  } catch (err) {
    showToast('Lỗi xóa Proxy: ' + err.message, 'error');
  }
}
window.deleteVaultProxy = deleteVaultProxy;

async function bulkDeleteSelectedProxies() {
  const ids = [..._proxyVaultSelectedIds];
  if (!ids.length) return;
  try {
    const res = await requestJson('/api/admin/proxies/bulk-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids, clearBots: true })
    });
    if (!res.ok) throw new Error(res.data?.error || 'Không thể xóa hàng loạt.');
    _proxyVaultSelectedIds.clear();
    _proxyVaultList = Array.isArray(res.data?.proxies) ? res.data.proxies : [];
    _proxyVaultBots = Array.isArray(res.data?.bots) ? res.data.bots : _proxyVaultBots;
    renderProxyVaultStats();
    renderProxyVaultTable();
    syncFleetCardsAfterProxyMutation();
    showToast(res.data?.message || 'Đã xóa các Proxy đã chọn.', 'success');
  } catch (err) {
    showToast('Lỗi xóa Proxy: ' + err.message, 'error');
  }
}
window.bulkDeleteSelectedProxies = bulkDeleteSelectedProxies;

function exportVaultProxiesTxt(format = 'colon') {
  window.location.href = '/api/admin/proxies/export?format=' + encodeURIComponent(String(format));
}
window.exportVaultProxiesTxt = exportVaultProxiesTxt;

function openProxyAssignModal(proxyId) {
  const p = _proxyVaultList.find((x) => x.id === String(proxyId));
  if (!p) return;
  _proxyAssignTargetId = p.id;
  _proxyAssignSelectedBots = new Set((p.assignedBotIds || []).map((x) => String(x)));
  const sumEl = document.getElementById('proxyAssignProxySummary');
  if (sumEl) {
    sumEl.textContent = p.host + ':' + p.port + (p.username ? (' (' + p.username + ')') : '') + (p.note ? (' — ' + p.note) : '');
  }
  const searchEl = document.getElementById('proxyBotSearchInput');
  if (searchEl) searchEl.value = '';
  renderProxyAssignBotsGrid();
  const modal = document.getElementById('proxyAssignBotsModal');
  if (typeof openAccessibleModal === 'function') openAccessibleModal(modal);
  else if (modal) modal.classList.remove('hidden');
}
window.openProxyAssignModal = openProxyAssignModal;

function closeProxyAssignModal() {
  const modal = document.getElementById('proxyAssignBotsModal');
  if (typeof closeAccessibleModal === 'function') closeAccessibleModal(modal);
  else if (modal) modal.classList.add('hidden');
  _proxyAssignTargetId = null;
}
window.closeProxyAssignModal = closeProxyAssignModal;

function toggleProxyAssignBot(botId, checked) {
  const id = String(botId || '').trim();
  if (!id) return;
  if (checked) _proxyAssignSelectedBots.add(id);
  else _proxyAssignSelectedBots.delete(id);
  const cntEl = document.getElementById('proxyAssignSelectedCount');
  if (cntEl) cntEl.textContent = String(_proxyAssignSelectedBots.size);
}
window.toggleProxyAssignBot = toggleProxyAssignBot;

function quickSelectProxyBots(mode) {
  if (mode === 'none') {
    _proxyAssignSelectedBots.clear();
  } else if (mode === 'all') {
    _proxyVaultBots.forEach((b) => _proxyAssignSelectedBots.add(String(b.workerId)));
  } else if (mode === 'free') {
    _proxyVaultBots.forEach((b) => {
      if (!b.currentProxyLabel || String(b.currentProxyId) === String(_proxyAssignTargetId)) {
        _proxyAssignSelectedBots.add(String(b.workerId));
      }
    });
  }
  renderProxyAssignBotsGrid();
}
window.quickSelectProxyBots = quickSelectProxyBots;

function renderProxyAssignBotsGrid() {
  const grid = document.getElementById('proxyAssignBotsGrid');
  const cntEl = document.getElementById('proxyAssignSelectedCount');
  if (cntEl) cntEl.textContent = String(_proxyAssignSelectedBots.size);
  if (!grid) return;

  const q = String(document.getElementById('proxyBotSearchInput')?.value || '').trim().toLowerCase();
  const filtered = _proxyVaultBots.filter((b) => {
    if (!q) return true;
    return String(b.workerId).toLowerCase().includes(q) || String(b.currentProxyLabel || '').toLowerCase().includes(q);
  });

  if (!filtered.length) {
    grid.innerHTML = '<div style="color:var(--muted);padding:12px;grid-column:1/-1;">Không có Bot ID nào khớp từ khóa.</div>';
    return;
  }

  grid.innerHTML = filtered.map((b) => {
    const wid = String(b.workerId);
    const checked = _proxyAssignSelectedBots.has(wid);
    const widArg = escapeHtml(JSON.stringify(wid));
    const curProxyOther = b.currentProxyLabel && String(b.currentProxyId) !== String(_proxyAssignTargetId);
    const stDot = b.online ? '<span class="proxy-bot-dot is-on"></span>' : '<span class="proxy-bot-dot"></span>';
    return '<label class="bot-check-item' + (curProxyOther ? ' bot-occupied' : '') + '">' +
      '<input type="checkbox" ' + (checked ? 'checked' : '') + ' onchange="toggleProxyAssignBot(' + widArg + ', this.checked)">' +
      '<div style="min-width:0;">' +
        '<div style="display:flex;align-items:center;gap:6px;">' + stDot + '<strong style="color:var(--accent-text);font-family:var(--font-mono);font-size:12.5px;">ID: ' + escapeHtml(wid) + '</strong></div>' +
        (curProxyOther
          ? '<span class="badge-occupied" style="font-size:10px;">Đang dùng: ' + escapeHtml(b.currentProxyLabel) + ' (sẽ thay thế)</span>'
          : (b.currentProxyLabel ? '<span style="font-size:10px;color:var(--green);">Đang gắn Proxy này</span>' : '<span style="font-size:10px;color:var(--muted);">Chưa có Proxy</span>')) +
      '</div>' +
    '</label>';
  }).join('');
}
window.renderProxyAssignBotsGrid = renderProxyAssignBotsGrid;

async function saveProxyBotAssignments() {
  if (!_proxyAssignTargetId) return;
  const btn = document.getElementById('proxyAssignSaveBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Đang áp dụng...'; }
  try {
    const res = await requestJson('/api/admin/proxies/' + encodeURIComponent(_proxyAssignTargetId) + '/assign', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ botIds: [..._proxyAssignSelectedBots], mode: 'set' })
    });
    if (!res.ok || !res.data?.ok) throw new Error(res.data?.error || 'Không thể gán Proxy.');
    _proxyVaultList = Array.isArray(res.data.proxies) ? res.data.proxies : _proxyVaultList;
    _proxyVaultBots = Array.isArray(res.data.bots) ? res.data.bots : _proxyVaultBots;
    renderProxyVaultStats();
    renderProxyVaultTable();
    syncFleetCardsAfterProxyMutation();
    closeProxyAssignModal();
    showToast(res.data.message || 'Đã gán Proxy cho các bot!', 'success');
  } catch (err) {
    showToast('Lỗi gán Proxy: ' + err.message, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Lưu gán Proxy'; }
  }
}
window.saveProxyBotAssignments = saveProxyBotAssignments;

function parseClientProxyString(raw) {
  let clean = String(raw || '').trim().replace(/^['"`]+|['"`]+$/g, '');
  if (!clean) return { ok: false, error: 'Vui lòng dán chuỗi Proxy (ip:port:user:pass hoặc socks5://...)' };
  const schemeMatch = clean.match(/^socks5h?:\/\/(.+)$/i);
  if (schemeMatch) {
    clean = schemeMatch[1];
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(clean)) {
    return { ok: false, error: 'Chỉ hỗ trợ SOCKS5 Proxy.' };
  }
  let host = '';
  let port = '';
  let username = '';
  let password = '';
  let matched = false;
  const atIdx = clean.lastIndexOf('@');
  if (atIdx !== -1) {
    const left = clean.slice(0, atIdx);
    const right = clean.slice(atIdx + 1);
    const rightCols = right.split(':');
    const leftCols = left.split(':');
    if (rightCols.length === 2 && /^\d+$/.test(rightCols[1])) {
      host = rightCols[0]; port = rightCols[1];
      const uIdx = left.indexOf(':');
      username = uIdx === -1 ? left : left.slice(0, uIdx);
      password = uIdx === -1 ? '' : left.slice(uIdx + 1);
      matched = true;
    } else if (leftCols.length === 2 && /^\d+$/.test(leftCols[1])) {
      host = leftCols[0]; port = leftCols[1];
      const uIdx = right.indexOf(':');
      username = uIdx === -1 ? right : right.slice(0, uIdx);
      password = uIdx === -1 ? '' : right.slice(uIdx + 1);
      matched = true;
    }
  } else {
    const sep = ['|', ';', '\t', ','].find((s) => clean.includes(s));
    const cols = sep ? clean.split(sep).map((x) => x.trim()) : clean.split(':');
    if (cols.length >= 2 && /^\d{1,5}$/.test(String(cols[1]).trim())) {
      host = cols[0].trim();
      port = cols[1].trim();
      username = (cols[2] || '').trim();
      password = sep ? (cols[3] || '') : cols.slice(3).join(':');
      matched = true;
    }
  }
  if (!matched || !host || !port) {
    return { ok: false, error: 'Không nhận diện được định dạng Proxy hợp lệ.' };
  }
  return { ok: true, host, port, username, password };
}

function openEditVaultProxyModal(proxyId) {
  const p = _proxyVaultList.find((x) => x.id === String(proxyId));
  if (!p) return;
  _proxyEditTargetId = p.id;
  const pasteEl = document.getElementById('proxyEditQuickPaste'); if (pasteEl) pasteEl.value = '';
  const hEl = document.getElementById('proxyEditHostInput'); if (hEl) hEl.value = p.host || '';
  const pEl = document.getElementById('proxyEditPortInput'); if (pEl) pEl.value = p.port ? String(p.port) : '';
  const uEl = document.getElementById('proxyEditUserInput'); if (uEl) uEl.value = p.username || '';
  const pwEl = document.getElementById('proxyEditPassInput');
  if (pwEl) {
    pwEl.value = '';
    pwEl.placeholder = p.hasPassword
      ? '•••••••• (Đã lưu — để trống để giữ nguyên)'
      : 'Mật khẩu proxy...';
  }
  const nEl = document.getElementById('proxyEditNoteInput'); if (nEl) nEl.value = p.note || '';
  const hintEl = document.getElementById('proxyEditAssignedHint');
  if (hintEl) {
    const assigned = Array.isArray(p.assignedBotIds) ? p.assignedBotIds : [];
    hintEl.textContent = assigned.length
      ? ('Proxy chỉ dùng cho kết nối tới máy chủ Minecraft. Khi lưu sẽ tự đồng bộ cho ' + assigned.length + ' bot: ' + assigned.map((id) => 'ID: ' + id).join(', '))
      : 'Proxy này chỉ áp dụng để kết nối tới máy chủ Minecraft. Hiện chưa gán cho bot nào.';
  }
  const modal = document.getElementById('proxyEditModal');
  if (typeof openAccessibleModal === 'function') openAccessibleModal(modal);
  else if (modal) modal.classList.remove('hidden');
}
window.openEditVaultProxyModal = openEditVaultProxyModal;

function closeEditVaultProxyModal() {
  const modal = document.getElementById('proxyEditModal');
  if (typeof closeAccessibleModal === 'function') closeAccessibleModal(modal);
  else if (modal) modal.classList.add('hidden');
  _proxyEditTargetId = null;
}
window.closeEditVaultProxyModal = closeEditVaultProxyModal;

function applyEditVaultProxyQuickPaste() {
  const inputEl = document.getElementById('proxyEditQuickPaste');
  const parsed = parseClientProxyString(inputEl?.value || '');
  if (!parsed.ok) {
    showToast(parsed.error, parsed.error.includes('Chỉ hỗ trợ') ? 'error' : 'warning');
    return;
  }
  const hEl = document.getElementById('proxyEditHostInput'); if (hEl) hEl.value = parsed.host;
  const pEl = document.getElementById('proxyEditPortInput'); if (pEl) pEl.value = parsed.port;
  const uEl = document.getElementById('proxyEditUserInput'); if (uEl) uEl.value = parsed.username;
  const pwEl = document.getElementById('proxyEditPassInput'); if (pwEl) pwEl.value = parsed.password;
  if (inputEl) inputEl.value = '';
  showToast('Đã điền thông số Proxy — nhấn Lưu thay đổi để cập nhật.', 'success');
}
window.applyEditVaultProxyQuickPaste = applyEditVaultProxyQuickPaste;

async function saveEditVaultProxy() {
  if (!_proxyEditTargetId) return;
  const host = String(document.getElementById('proxyEditHostInput')?.value || '').trim();
  const portNum = Number(document.getElementById('proxyEditPortInput')?.value || 0);
  const username = String(document.getElementById('proxyEditUserInput')?.value || '').trim();
  const password = String(document.getElementById('proxyEditPassInput')?.value || '');
  const note = String(document.getElementById('proxyEditNoteInput')?.value || '').trim();
  if (!host || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    showToast('Vui lòng nhập Host/IP và Port hợp lệ (1–65535).', 'warning');
    return;
  }
  const btn = document.getElementById('proxyEditSaveBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Đang lưu...'; }
  try {
    const res = await requestJson('/api/admin/proxies/' + encodeURIComponent(_proxyEditTargetId), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        proxy: { protocol: 'socks5', host, port: portNum, username, password },
        clearPassword: !username && !password,
        note
      })
    });
    if (!res.ok || !res.data?.ok) throw new Error(res.data?.error || 'Không thể cập nhật Proxy.');
    _proxyVaultList = Array.isArray(res.data.proxies) ? res.data.proxies : _proxyVaultList;
    _proxyVaultBots = Array.isArray(res.data.bots) ? res.data.bots : _proxyVaultBots;
    renderProxyVaultStats();
    renderProxyVaultTable();
    closeEditVaultProxyModal();
    syncFleetCardsAfterProxyMutation();
    showToast(res.data.message || 'Đã cập nhật thông tin Proxy.', 'success');
  } catch (err) {
    showToast('Lỗi cập nhật Proxy: ' + err.message, 'error', 4500);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Lưu thay đổi'; }
  }
}
window.saveEditVaultProxy = saveEditVaultProxy;

function applyDetailProxyQuickPaste() {
  const inputEl = document.getElementById('detailProxyQuickPaste');
  const parsed = parseClientProxyString(inputEl?.value || '');
  if (!parsed.ok) {
    showToast(parsed.error, parsed.error.includes('Chỉ hỗ trợ') ? 'error' : 'warning');
    return;
  }
  const chk = document.getElementById('detailProxyEnabled'); if (chk) chk.checked = true;
  const hEl = document.getElementById('detailProxyHost'); if (hEl) hEl.value = parsed.host;
  const pEl = document.getElementById('detailProxyPort'); if (pEl) pEl.value = parsed.port;
  const uEl = document.getElementById('detailProxyUsername'); if (uEl) uEl.value = parsed.username;
  const pwEl = document.getElementById('detailProxyPassword'); if (pwEl) pwEl.value = parsed.password;
  if (inputEl) inputEl.value = '';
  showToast('Đã điền thông số Proxy — nhấn Lưu Proxy để áp dụng.', 'success');
}
window.applyDetailProxyQuickPaste = applyDetailProxyQuickPaste;
