(function () {
  'use strict';

  var CLIENT_CHIPS = [
    { label: '自动识别', target: '' },
    { label: 'Clash / Mihomo', target: 'ClashMeta' },
    { label: 'sing-box', target: 'sing-box' },
    { label: 'Shadowrocket', target: 'Shadowrocket' },
    { label: 'Surge', target: 'Surge' },
    { label: 'Loon', target: 'Loon' },
    { label: 'URI', target: 'URI' },
  ];

  var COMMON_EXCLUDE_FILTER = '流量|剩余|到期|套餐|官网|网址|切换|重置|过期|更新|通知|群|失联|邀请|返利';

  var VIEW_TITLES = {
    export: '统一出口',
    subs: '订阅储备池',
    account: '账户与安全',
    admin: '用户管理',
  };

  var state = {
    user: window.__SUB_STORE_AUTH__ || null,
    view: 'export',
    theme: localStorage.getItem('sub_store_theme') || 'auto',

    subs: [],
    subsSearch: '',
    flows: {},

    links: [],
    activeExportId: null,
    draft: null, // { linkId, selectionMode, selectedNodes: Set, excludedNodes: Set }
    savingExport: false,

    nodePool: {
      loading: false,
      fetchedAt: null,
      totalNodes: 0,
      subscriptions: [],
      error: null,
    },

    picker: {
      search: '',
      subFilter: '__all__',
      protoFilter: '__all__',
      checkedFilter: 'all', // 'all' | 'checked' | 'unchecked'
      groupMode: 'grouped', // 'grouped' | 'flat'
      collapsedSubs: {},
      refreshingSubs: {},
    },

    adminUsers: [],
    adminLoading: false,

    notify: null,
    notifyLoading: false,
    notifyBusy: false,

    localEditor: null,
  };

  var localNodeItemSeq = 0;

  var dom = {
    sidebar: document.getElementById('sidebar'),
    sidebarBackdrop: document.getElementById('sidebarBackdrop'),
    sidebarCloseBtn: document.getElementById('sidebarCloseBtn'),
    mobileMenuBtn: document.getElementById('mobileMenuBtn'),
    mobileViewTitle: document.getElementById('mobileViewTitle'),
    mobileUserPill: document.getElementById('mobileUserPill'),
    navList: document.getElementById('navList'),
    navExportCount: document.getElementById('navExportCount'),
    navSubsCount: document.getElementById('navSubsCount'),
    navAdminBtn: document.getElementById('navAdminBtn'),
    themeToggleBtn: document.getElementById('themeToggleBtn'),
    themeIcon: document.getElementById('themeIcon'),
    themeLabel: document.getElementById('themeLabel'),
    userAvatar: document.getElementById('userAvatar'),
    sidebarUserName: document.getElementById('sidebarUserName'),
    sidebarRoleBadge: document.getElementById('sidebarRoleBadge'),
    sidebarUsername: document.getElementById('sidebarUsername'),
    logoutBtn: document.getElementById('logoutBtn'),
    mainContent: document.getElementById('mainContent'),
    modalRoot: document.getElementById('modalRoot'),
    toastStack: document.getElementById('toastStack'),
  };

  /* -------------------- Utilities -------------------- */

  function escapeHtml(val) {
    return String(val == null ? '' : val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(msg, type) {
    var el = document.createElement('div');
    el.className = 'toast ' + (type || 'info');
    el.textContent = msg;
    dom.toastStack.appendChild(el);
    setTimeout(function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 3200);
  }

  async function copyText(text, successMsg) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      showToast(successMsg || '已复制到剪贴板', 'ok');
    } catch (e) {
      showToast('复制失败，请手动选中复制', 'err');
    }
  }

  async function apiFetch(url, options) {
    var opts = Object.assign({ credentials: 'same-origin', cache: 'no-store' }, options || {});
    opts.headers = Object.assign({}, opts.headers || {});
    if (opts.body !== undefined && typeof opts.body !== 'string') {
      opts.body = JSON.stringify(opts.body);
      if (!opts.headers['Content-Type']) {
        opts.headers['Content-Type'] = 'application/json';
      }
    }

    var res = await fetch(url, opts);
    if (res.status === 401) {
      location.replace('/auth/login?redirect=' + encodeURIComponent(location.pathname + location.search));
      throw new Error('登录已失效，正在跳转登录页');
    }

    var text = await res.text();
    var json = null;
    try {
      json = JSON.parse(text);
    } catch (e) {
      // ignore non-json
    }

    if (!res.ok || (json && json.status === 'failed')) {
      var errMsg =
        (json && json.error && (json.error.message || json.error.code)) ||
        (json && json.message) ||
        '请求失败 (' + res.status + ')';
      throw new Error(errMsg);
    }

    return json && json.data !== undefined ? json.data : json;
  }

  function formatBytes(bytes) {
    var n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '0 B';
    var units = ['B', 'KB', 'MB', 'GB', 'TB'];
    var idx = 0;
    while (n >= 1024 && idx < units.length - 1) {
      n /= 1024;
      idx++;
    }
    return (idx === 0 ? n.toFixed(0) : n.toFixed(2)) + ' ' + units[idx];
  }

  function formatTimestamp(ts) {
    if (!ts) return '-';
    var n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return '-';
    if (n < 1e12) n *= 1000;
    return new Date(n).toLocaleString('zh-CN', { hour12: false });
  }

  function formatDateOnly(ts) {
    if (!ts) return '';
    var n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1e12) n *= 1000;
    return new Date(n).toLocaleDateString('zh-CN');
  }

  function generateSubSlug(displayName) {
    var ascii = String(displayName || '')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 20);
    var suffix = Date.now().toString(36).slice(-4) + Math.random().toString(36).slice(2, 5);
    return (ascii ? ascii + '-' : 'sub-') + suffix;
  }

  function getExportLinks() {
    return state.links.filter(function (l) {
      return l.sourceType === 'all';
    });
  }

  function getLegacyLinks() {
    return state.links.filter(function (l) {
      return l.sourceType !== 'all';
    });
  }

  function getActiveExportLink() {
    var exports = getExportLinks();
    if (!exports.length) return null;
    var found = exports.find(function (l) {
      return l.id === state.activeExportId;
    });
    return found || exports[0];
  }

  function normalizeClientSelectionMode(mode) {
    if (mode === 'selected' || mode === 'subs') return mode;
    return 'all';
  }

  function getSubNameFromNodeKey(nodeKey) {
    var str = String(nodeKey || '');
    var idx = str.indexOf('::');
    return idx > 0 ? str.slice(0, idx) : '';
  }

  function initDraftForLink(link) {
    if (!link) {
      state.draft = null;
      return;
    }
    state.activeExportId = link.id;
    state.draft = {
      linkId: link.id,
      selectionMode: normalizeClientSelectionMode(link.selectionMode),
      selectedSubs: new Set(Array.isArray(link.selectedSubs) ? link.selectedSubs : []),
      selectedNodes: new Set(Array.isArray(link.selectedNodes) ? link.selectedNodes : []),
      excludedNodes: new Set(Array.isArray(link.excludedNodes) ? link.excludedNodes : []),
    };
  }

  function setsEqual(setA, arrB) {
    var setB = new Set(Array.isArray(arrB) ? arrB : []);
    if (setA.size !== setB.size) return false;
    var same = true;
    setA.forEach(function (v) {
      if (!setB.has(v)) same = false;
    });
    return same;
  }

  function isExportDirty() {
    var link = getActiveExportLink();
    if (!link || !state.draft || state.draft.linkId !== link.id) return false;
    var savedMode = normalizeClientSelectionMode(link.selectionMode);
    if (state.draft.selectionMode !== savedMode) return true;
    if (!setsEqual(state.draft.selectedSubs, link.selectedSubs)) return true;
    if (!setsEqual(state.draft.selectedNodes, link.selectedNodes)) return true;
    if (!setsEqual(state.draft.excludedNodes, link.excludedNodes)) return true;
    return false;
  }

  function isNodeChecked(nodeKey) {
    if (!state.draft) return false;
    if (state.draft.selectionMode === 'subs') {
      var subName = getSubNameFromNodeKey(nodeKey);
      if (subName && state.draft.selectedSubs.has(subName)) {
        return !state.draft.excludedNodes.has(nodeKey);
      }
      return state.draft.selectedNodes.has(nodeKey);
    }
    if (state.draft.selectionMode === 'selected') {
      return state.draft.selectedNodes.has(nodeKey);
    }
    return !state.draft.excludedNodes.has(nodeKey);
  }

  function setNodeChecked(nodeKey, checked) {
    if (!state.draft) return;
    if (state.draft.selectionMode === 'subs') {
      var subName = getSubNameFromNodeKey(nodeKey);
      if (subName && state.draft.selectedSubs.has(subName)) {
        if (checked) state.draft.excludedNodes.delete(nodeKey);
        else state.draft.excludedNodes.add(nodeKey);
      } else {
        if (checked) state.draft.selectedNodes.add(nodeKey);
        else state.draft.selectedNodes.delete(nodeKey);
      }
      return;
    }
    if (state.draft.selectionMode === 'selected') {
      if (checked) state.draft.selectedNodes.add(nodeKey);
      else state.draft.selectedNodes.delete(nodeKey);
    } else {
      if (checked) state.draft.excludedNodes.delete(nodeKey);
      else state.draft.excludedNodes.add(nodeKey);
    }
  }

  function clearSubNodeOverrides(subName) {
    if (!state.draft || !subName) return;
    var prefix = subName + '::';
    Array.from(state.draft.selectedNodes).forEach(function (k) {
      if (k.indexOf(prefix) === 0) state.draft.selectedNodes.delete(k);
    });
    Array.from(state.draft.excludedNodes).forEach(function (k) {
      if (k.indexOf(prefix) === 0) state.draft.excludedNodes.delete(k);
    });
  }

  function toggleSubFollow(subName, nextFollow) {
    if (!state.draft || !subName) return;
    clearSubNodeOverrides(subName);
    if (nextFollow) state.draft.selectedSubs.add(subName);
    else state.draft.selectedSubs.delete(subName);
  }

  function compileClientExcludeRegex(pattern) {
    var trimmed = String(pattern || '').trim();
    if (!trimmed) return null;
    try {
      return new RegExp(trimmed, 'i');
    } catch (e) {
      return null;
    }
  }

  function countLoadedSelectedNodes(excludeRe) {
    var subs = state.nodePool.subscriptions || [];
    var total = 0;
    var selected = 0;
    var globalExcludedSelected = 0;
    for (var i = 0; i < subs.length; i++) {
      var nodes = subs[i].nodes || [];
      for (var j = 0; j < nodes.length; j++) {
        total++;
        var node = nodes[j];
        if (isNodeChecked(node.key)) {
          selected++;
          if (excludeRe) {
            var rawName = node.originalName != null ? node.originalName : node.name;
            if (excludeRe.test(String(rawName || ''))) {
              globalExcludedSelected++;
            }
          }
        }
      }
    }
    return {
      selected: selected,
      total: total,
      globalExcludedSelected: globalExcludedSelected,
      effectiveSelected: Math.max(0, selected - globalExcludedSelected),
    };
  }

  function applyTheme(theme) {
    state.theme = theme;
    localStorage.setItem('sub_store_theme', theme);
    if (theme === 'dark' || theme === 'light') {
      document.documentElement.setAttribute('data-theme', theme);
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
    var map = {
      auto: { icon: '◐', label: '主题：自动' },
      light: { icon: '☀', label: '主题：浅色' },
      dark: { icon: '☾', label: '主题：深色' },
    };
    var cfg = map[theme] || map.auto;
    dom.themeIcon.textContent = cfg.icon;
    dom.themeLabel.textContent = cfg.label;
  }

  function closeSidebarMobile() {
    dom.sidebar.classList.remove('open');
    dom.sidebarBackdrop.classList.add('hidden');
  }

  function openSidebarMobile() {
    dom.sidebar.classList.add('open');
    dom.sidebarBackdrop.classList.remove('hidden');
  }

  /* -------------------- Data Loading -------------------- */

  async function loadCoreData() {
    var results = await Promise.all([
      apiFetch('/auth/api/me'),
      apiFetch('/api/subs'),
      apiFetch('/auth/api/links'),
    ]);
    var meData = results[0];
    var subsData = results[1];
    var linksData = results[2];

    if (meData && meData.user) {
      state.user = Object.assign({}, meData.user, {
        displayName: meData.user.displayName || meData.user.username,
      });
    }
    state.subs = Array.isArray(subsData) ? subsData : [];
    state.links = Array.isArray(linksData) ? linksData : [];

    var active = getActiveExportLink();
    if (!active) {
      state.activeExportId = null;
      state.draft = null;
    } else if (!state.draft || state.draft.linkId !== active.id || !isExportDirty()) {
      initDraftForLink(active);
    }

    updateShellChrome();
  }

  async function loadNodePool(opts) {
    var refresh = Boolean(opts && opts.refresh);
    var subName = opts && opts.subName ? String(opts.subName) : '';

    if (subName) {
      state.picker.refreshingSubs[subName] = true;
    } else {
      state.nodePool.loading = true;
      state.nodePool.error = null;
    }
    renderCurrentView();

    try {
      var qs = [];
      if (refresh) qs.push('refresh=1');
      if (subName) qs.push('sub=' + encodeURIComponent(subName));
      var url = '/auth/api/nodes' + (qs.length ? '?' + qs.join('&') : '');
      var data = await apiFetch(url);

      if (subName) {
        var incoming = (data.subscriptions && data.subscriptions[0]) || null;
        if (incoming) {
          var existingList = state.nodePool.subscriptions.slice();
          var idx = existingList.findIndex(function (s) {
            return s.name === subName;
          });
          if (idx >= 0) existingList[idx] = incoming;
          else existingList.push(incoming);
          state.nodePool.subscriptions = existingList;
          state.nodePool.totalNodes = existingList.reduce(function (sum, s) {
            return sum + (s.nodeCount || 0);
          }, 0);
          state.nodePool.fetchedAt = data.fetchedAt || Date.now();
        }
      } else {
        state.nodePool.subscriptions = Array.isArray(data.subscriptions) ? data.subscriptions : [];
        state.nodePool.totalNodes = Number(data.totalNodes || 0);
        state.nodePool.fetchedAt = data.fetchedAt || Date.now();
      }
      return data;
    } catch (err) {
      if (!subName) {
        state.nodePool.error = err.message || '加载节点失败';
      }
      showToast('拉取节点失败：' + (err.message || err), 'err');
      return null;
    } finally {
      if (subName) {
        delete state.picker.refreshingSubs[subName];
      } else {
        state.nodePool.loading = false;
      }
      renderCurrentView();
    }
  }

  async function loadFlowForSub(sub) {
    if (!sub || !sub.name || sub.noFlow) return;
    if (sub.source === 'local' && !sub.subUserinfo && !['localFirst', 'remoteFirst'].includes(sub.mergeSources)) {
      return;
    }
    state.flows[sub.name] = { loading: true };
    try {
      var data = await apiFetch('/api/sub/flow/' + encodeURIComponent(sub.name));
      state.flows[sub.name] = { loading: false, data: data };
    } catch (e) {
      state.flows[sub.name] = { loading: false, unavailable: true };
    }
    if (state.view === 'subs') {
      renderCurrentView();
    }
  }

  function loadAllFlows() {
    state.subs.forEach(function (sub) {
      if (!state.flows[sub.name]) {
        loadFlowForSub(sub);
      }
    });
  }

  async function loadAdminUsers() {
    if (!state.user || state.user.role !== 'admin') return;
    state.adminLoading = true;
    renderCurrentView();
    try {
      var list = await apiFetch('/auth/api/admin/users');
      state.adminUsers = Array.isArray(list) ? list : [];
    } catch (err) {
      showToast('加载用户列表失败：' + err.message, 'err');
    } finally {
      state.adminLoading = false;
      renderCurrentView();
    }
  }

  async function loadNotifyConfig() {
    state.notifyLoading = true;
    if (state.view === 'account') renderCurrentView();
    try {
      state.notify = await apiFetch('/auth/api/notify');
    } catch (err) {
      showToast('加载通知配置失败：' + err.message, 'err');
    } finally {
      state.notifyLoading = false;
      if (state.view === 'account') renderCurrentView();
    }
  }

  /* -------------------- Chrome & Navigation -------------------- */

  function updateShellChrome() {
    var user = state.user || {};
    var displayName = user.displayName || user.username || 'User';
    dom.sidebarUserName.textContent = displayName;
    dom.sidebarUsername.textContent = '@' + (user.username || '-');
    dom.userAvatar.textContent = displayName.slice(0, 1).toUpperCase();
    dom.mobileUserPill.textContent = displayName;

    if (user.role === 'admin') {
      dom.sidebarRoleBadge.classList.remove('hidden');
      dom.navAdminBtn.classList.remove('hidden');
    } else {
      dom.sidebarRoleBadge.classList.add('hidden');
      dom.navAdminBtn.classList.add('hidden');
    }

    dom.navExportCount.textContent = String(getExportLinks().length);
    dom.navSubsCount.textContent = String(state.subs.length);
    dom.mobileViewTitle.textContent = VIEW_TITLES[state.view] || 'Sub-Store';

    var navBtns = dom.navList.querySelectorAll('.nav-item');
    navBtns.forEach(function (btn) {
      btn.classList.toggle('active', btn.dataset.view === state.view);
    });
  }

  function switchView(nextView) {
    if (nextView === 'admin' && (!state.user || state.user.role !== 'admin')) {
      return;
    }
    state.view = nextView;
    closeSidebarMobile();
    updateShellChrome();
    renderCurrentView();
    if (nextView === 'subs') {
      loadAllFlows();
    } else if (nextView === 'account') {
      if (!state.notify && !state.notifyLoading) {
        loadNotifyConfig();
      }
    } else if (nextView === 'admin') {
      loadAdminUsers();
    }
  }

  /* -------------------- Export View -------------------- */

  function getFilteredNodesContext() {
    var poolSubs = state.nodePool.subscriptions || [];
    var search = state.picker.search.trim().toLowerCase();
    var subFilter = state.picker.subFilter;
    var protoFilter = state.picker.protoFilter;
    var checkedFilter = state.picker.checkedFilter;

    var protoSet = new Set();
    var visibleGroups = [];
    var visibleFlat = [];

    for (var i = 0; i < poolSubs.length; i++) {
      var subGroup = poolSubs[i];
      var allSubNodes = subGroup.nodes || [];
      for (var p = 0; p < allSubNodes.length; p++) {
        if (allSubNodes[p].type) protoSet.add(allSubNodes[p].type);
      }

      if (subFilter !== '__all__' && subGroup.name !== subFilter) {
        continue;
      }

      var filteredNodes = [];
      for (var j = 0; j < allSubNodes.length; j++) {
        var node = allSubNodes[j];
        if (protoFilter !== '__all__' && node.type !== protoFilter) continue;
        var checked = isNodeChecked(node.key);
        if (checkedFilter === 'checked' && !checked) continue;
        if (checkedFilter === 'unchecked' && checked) continue;
        if (search) {
          var haystack = (
            node.name +
            ' ' +
            node.server +
            ' ' +
            node.type +
            ' ' +
            (node.subDisplayName || node.subName)
          ).toLowerCase();
          if (haystack.indexOf(search) === -1) continue;
        }
        filteredNodes.push(node);
        visibleFlat.push(node);
      }

      // Include error subscription groups in grouped mode unless filtered to checked-only
      if (
        filteredNodes.length > 0 ||
        (subGroup.status === 'error' && checkedFilter !== 'checked' && !search && protoFilter === '__all__')
      ) {
        visibleGroups.push({
          sub: subGroup,
          nodes: filteredNodes,
        });
      }
    }

    return {
      protos: Array.from(protoSet).sort(),
      groups: visibleGroups,
      flat: visibleFlat,
    };
  }

  function renderNodeRow(node, showSubTag, excludeRe) {
    var checked = isNodeChecked(node.key);
    var rawName = node.originalName != null ? node.originalName : node.name;
    var matchedExclude = Boolean(excludeRe && excludeRe.test(String(rawName || '')));
    var protoClass = 'proto-' + String(node.type || '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
    return (
      '<div class="node-row' + (checked ? ' is-checked' : '') + '"' + (matchedExclude ? ' style="opacity:0.62;"' : '') + ' data-action="toggle-node" data-node-key="' + escapeHtml(node.key) + '">' +
        '<input class="node-check" type="checkbox" ' + (checked ? 'checked' : '') + ' tabindex="-1" />' +
        '<div class="node-main">' +
          '<div class="node-name">' + escapeHtml(node.name || '(未命名节点)') + '</div>' +
          '<div class="node-meta">' +
            '<span class="proto-badge ' + protoClass + '">' + escapeHtml(node.type || 'unknown') + '</span>' +
            '<span class="mono">' + escapeHtml(node.server || '-') + (node.port ? ':' + escapeHtml(node.port) : '') + '</span>' +
            (showSubTag ? '<span class="mini-tag">' + escapeHtml(node.subDisplayName || node.subName) + '</span>' : '') +
            (matchedExclude ? '<span class="badge badge-warn">全局规则已排除</span>' : '') +
          '</div>' +
        '</div>' +
        '<div class="node-tags">' +
          (node.network ? '<span class="mini-tag">' + escapeHtml(node.network) + '</span>' : '') +
          (node.tls ? '<span class="mini-tag">TLS</span>' : '') +
          (node.udp ? '<span class="mini-tag">UDP</span>' : '') +
        '</div>' +
      '</div>'
    );
  }

  function renderExportView() {
    var exportLinks = getExportLinks();
    var active = getActiveExportLink();
    var activeExcludeRe = active ? compileClientExcludeRegex(active.excludeFilter) : null;
    var counts = countLoadedSelectedNodes(activeExcludeRe);
    var dirty = isExportDirty();

    var html =
      '<div class="page-header">' +
        '<div>' +
          '<h1 class="page-title">统一出口与节点勾选</h1>' +
          '<p class="page-desc">保留订阅原有节点名称，自由勾选要汇总到统一出口链接中的节点。</p>' +
        '</div>' +
        '<div class="header-actions">' +
          '<button class="btn" type="button" data-action="refresh-all-nodes"' + (state.nodePool.loading ? ' disabled' : '') + '>' +
            (state.nodePool.loading ? '刷新中…' : '↻ 刷新节点池') +
          '</button>' +
          '<button class="btn btn-primary" type="button" data-action="open-new-export">+ 新建统一出口</button>' +
        '</div>' +
      '</div>';

    if (!exportLinks.length) {
      html +=
        '<div class="empty-box">' +
          '<h3>还没有统一出口链接</h3>' +
          '<p>' +
            (state.subs.length === 0
              ? '先去“订阅储备池”添加订阅，或者先创建一个统一出口再慢慢勾选节点。'
              : '你的储备池里已有 ' + state.subs.length + ' 条订阅，点击下方按钮立即生成统一出口并开始勾选节点。') +
          '</p>' +
          '<div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">' +
            '<button class="btn btn-primary" type="button" data-action="quick-create-export">一键创建统一出口</button>' +
            '<button class="btn" type="button" data-action="goto-subs">前往订阅储备池</button>' +
          '</div>' +
        '</div>';
      dom.mainContent.innerHTML = html;
      return;
    }

    // Export link tabs
    html += '<div class="export-tabs">';
    for (var i = 0; i < exportLinks.length; i++) {
      var l = exportLinks[i];
      var isAct = active && l.id === active.id;
      html +=
        '<button class="export-tab' + (isAct ? ' active' : '') + '" type="button" data-action="select-export-tab" data-link-id="' + escapeHtml(l.id) + '">' +
          '<span>' + escapeHtml(l.name) + '</span>' +
          '<span class="badge ' + (l.enabled ? 'badge-ok' : 'badge-err') + '">' + (l.enabled ? '启用' : '停用') + '</span>' +
        '</button>';
    }
    html += '</div>';

    // Active Export Link Card
    if (active && state.draft) {
      var baseUrl = location.origin + '/s/' + active.token;
      var expired = active.expiresAt && Date.now() > active.expiresAt;
      var selectionMode = state.draft.selectionMode;
      var modeLabel =
        selectionMode === 'subs'
          ? '按订阅同步（勾选的订阅整组自动跟新，同时可对单个节点微调）'
          : selectionMode === 'selected'
            ? '自选节点（只导出勾选的节点）'
            : '全量排除（导出所有订阅节点，跳过取消勾选的）';

      html +=
        '<section class="card">' +
          '<div class="card-title-row">' +
            '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
              '<h2 class="card-title">' + escapeHtml(active.name) + '</h2>' +
              '<span class="badge ' + (active.enabled && !expired ? 'badge-ok' : 'badge-err') + '">' +
                (expired ? '已过期' : active.enabled ? '运行中' : '已停用') +
              '</span>' +
              '<span class="badge badge-muted">默认格式：' + escapeHtml(active.target || '按客户端自动识别') + '</span>' +
              '<span class="badge badge-muted">已拉取 ' + Number(active.accessCount || 0) + ' 次</span>' +
              (active.excludeFilter
                ? '<span class="badge badge-warn" title="全局排除正则：' + escapeHtml(active.excludeFilter) + '">全局排除：' +
                  escapeHtml(active.excludeFilter.length > 22 ? active.excludeFilter.slice(0, 22) + '…' : active.excludeFilter) +
                  '</span>'
                : '') +
            '</div>' +
            '<div class="header-actions">' +
              '<button class="btn btn-sm" type="button" data-action="toggle-export-enabled" data-link-id="' + escapeHtml(active.id) + '">' +
                (active.enabled ? '停用' : '启用') +
              '</button>' +
              '<button class="btn btn-sm" type="button" data-action="edit-export-meta" data-link-id="' + escapeHtml(active.id) + '">编辑配置</button>' +
              '<button class="btn btn-sm btn-danger-outline" type="button" data-action="delete-export" data-link-id="' + escapeHtml(active.id) + '">删除</button>' +
            '</div>' +
          '</div>' +

          '<div class="export-url-box">' +
            '<span class="export-url-text mono">' + escapeHtml(baseUrl) + '</span>' +
            '<button class="btn btn-primary btn-sm" type="button" data-action="copy-text" data-copy="' + escapeHtml(baseUrl) + '">复制统一链接</button>' +
          '</div>' +

          '<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">' +
            '<div class="client-chips">' +
              '<span style="font-size:12px;color:var(--text-muted);font-weight:600;">按客户端复制：</span>';
      for (var c = 0; c < CLIENT_CHIPS.length; c++) {
        var chip = CLIENT_CHIPS[c];
        var chipUrl = chip.target ? baseUrl + '/' + encodeURIComponent(chip.target) : baseUrl;
        html +=
          '<button class="chip-btn" type="button" data-action="copy-text" data-copy="' + escapeHtml(chipUrl) + '" data-copy-msg="已复制 ' + escapeHtml(chip.label) + ' 链接">' +
            escapeHtml(chip.label) +
          '</button>';
      }
      html +=
            '</div>' +
            '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
              '<span style="font-size:12px;color:var(--text-muted);" title="' + escapeHtml(modeLabel) + '">筛选模式：</span>' +
              '<div class="mode-switch">' +
                '<button class="mode-opt' + (selectionMode === 'subs' ? ' active' : '') + '" type="button" data-action="set-selection-mode" data-mode="subs">按订阅同步</button>' +
                '<button class="mode-opt' + (selectionMode === 'selected' ? ' active' : '') + '" type="button" data-action="set-selection-mode" data-mode="selected">自选节点</button>' +
                '<button class="mode-opt' + (selectionMode === 'all' ? ' active' : '') + '" type="button" data-action="set-selection-mode" data-mode="all">全量排除</button>' +
              '</div>' +
            '</div>' +
          '</div>' +
        '</section>';
    }

    // Node Picker Section
    if (state.subs.length === 0) {
      html +=
        '<div class="empty-box">' +
          '<h3>当前储备池还没有任何订阅</h3>' +
          '<p>点击下方按钮添加你的机场订阅或自建节点，然后回来勾选需要导出的节点。</p>' +
          '<button class="btn btn-primary" type="button" data-action="open-add-sub">+ 添加订阅到储备池</button>' +
        '</div>';
      dom.mainContent.innerHTML = html;
      return;
    }

    var ctx = getFilteredNodesContext();
    var poolSubs = state.nodePool.subscriptions || [];
    var poolSubMap = {};
    poolSubs.forEach(function (s) {
      poolSubMap[s.name] = s;
    });

    if (state.draft && state.draft.selectionMode === 'subs') {
      html +=
        '<section class="card follow-panel">' +
          '<div class="card-title-row">' +
            '<div>' +
              '<h2 class="card-title">订阅跟随开关（按订阅整组同步）</h2>' +
              '<div class="field-hint" style="margin-top:2px;">开启跟随的订阅在机场更新后会自动同步新增节点；未跟随的订阅更新不会进入出口（仍可在下方单独勾选个别节点）。</div>' +
            '</div>' +
            '<div class="header-actions">' +
              '<button class="btn btn-sm" type="button" data-action="follow-all-subs">全部跟随</button>' +
              '<button class="btn btn-sm" type="button" data-action="unfollow-all-subs">全部取消</button>' +
            '</div>' +
          '</div>' +
          '<div class="follow-grid">';
      for (var fs = 0; fs < state.subs.length; fs++) {
        var subItem = state.subs[fs];
        var isFollowed = state.draft.selectedSubs.has(subItem.name);
        var pEntry = poolSubMap[subItem.name];
        var pNodes = pEntry ? pEntry.nodes || [] : [];
        var checkedInP = 0;
        for (var pk = 0; pk < pNodes.length; pk++) {
          if (isNodeChecked(pNodes[pk].key)) checkedInP++;
        }
        var isPartial = !isFollowed && checkedInP > 0;
        var chipCls = 'follow-chip' + (isFollowed ? ' is-following' : isPartial ? ' is-partial' : '');
        var subTitle = subItem.displayName || subItem.name;
        var subStateLabel = !pEntry
          ? isFollowed
            ? '自动跟随'
            : '未跟随'
          : isFollowed
            ? '自动跟随 (' + checkedInP + '/' + pNodes.length + ')'
            : isPartial
              ? '仅单选 (' + checkedInP + '/' + pNodes.length + ')'
              : '未跟随 (' + pNodes.length + ' 节点)';

        html +=
          '<button class="' + chipCls + '" type="button" data-action="toggle-sub-follow" data-sub-name="' + escapeHtml(subItem.name) + '">' +
            '<span class="follow-check">' + (isFollowed ? '✓' : isPartial ? '◐' : '') + '</span>' +
            '<span class="follow-name">' + escapeHtml(subTitle) + '</span>' +
            '<span class="follow-meta">' + escapeHtml(subStateLabel) + '</span>' +
          '</button>';
      }
      html += '</div></section>';
    }

    html += '<section class="card">';
    html +=
      '<div class="card-title-row">' +
        '<div>' +
          '<h2 class="card-title">节点勾选工作台</h2>' +
          '<div class="field-hint" style="margin-top:2px;">' +
            '当前已选 <strong style="color:var(--primary);">' + counts.selected + '</strong> / ' + counts.total + ' 个在线节点' +
            (counts.globalExcludedSelected > 0
              ? '（全局排除规则命中 ' + counts.globalExcludedSelected + ' 个，实际导出 <strong style="color:var(--success);">' + counts.effectiveSelected + '</strong> 个）'
              : '') +
            (state.draft && state.draft.selectionMode === 'subs'
              ? '（已跟随 ' + state.draft.selectedSubs.size + ' 个订阅，可展开单独剔除或补选节点）'
              : state.draft && state.draft.selectionMode === 'selected'
                ? '（仅导出现已勾选节点；新增订阅不会自动加入出口）'
                : '（导出除未勾选外的所有节点；新增订阅默认包含）') +
          '</div>' +
        '</div>' +
        '<div class="header-actions">' +
          '<div class="mode-switch">' +
            '<button class="mode-opt' + (state.picker.groupMode === 'grouped' ? ' active' : '') + '" type="button" data-action="set-group-mode" data-group-mode="grouped">按订阅分组</button>' +
            '<button class="mode-opt' + (state.picker.groupMode === 'flat' ? ' active' : '') + '" type="button" data-action="set-group-mode" data-group-mode="flat">平铺列表</button>' +
          '</div>' +
        '</div>' +
      '</div>';

    // Toolbar
    html +=
      '<div class="toolbar-grid">' +
        '<input id="pickerSearchInput" class="input" type="search" placeholder="搜索节点名、服务器、协议或订阅名…" value="' + escapeHtml(state.picker.search) + '" />' +
        '<select id="pickerProtoSelect" class="select">' +
          '<option value="__all__">全部协议</option>';
    for (var pr = 0; pr < ctx.protos.length; pr++) {
      var pt = ctx.protos[pr];
      html += '<option value="' + escapeHtml(pt) + '"' + (state.picker.protoFilter === pt ? ' selected' : '') + '>' + escapeHtml(pt.toUpperCase()) + '</option>';
    }
    html +=
        '</select>' +
        '<select id="pickerCheckedSelect" class="select">' +
          '<option value="all"' + (state.picker.checkedFilter === 'all' ? ' selected' : '') + '>全部状态</option>' +
          '<option value="checked"' + (state.picker.checkedFilter === 'checked' ? ' selected' : '') + '>仅看已选</option>' +
          '<option value="unchecked"' + (state.picker.checkedFilter === 'unchecked' ? ' selected' : '') + '>仅看未选</option>' +
        '</select>' +
        '<button class="btn btn-sm" type="button" data-action="reset-picker-filters">重置筛选</button>' +
      '</div>';

    // Subscription pills
    if (poolSubs.length > 0) {
      html += '<div class="sub-pills">';
      html +=
        '<button class="pill-filter' + (state.picker.subFilter === '__all__' ? ' active' : '') + '" type="button" data-action="set-sub-filter" data-sub-name="__all__">' +
          '全部订阅 (' + counts.selected + '/' + counts.total + ')' +
        '</button>';
      for (var sp = 0; sp < poolSubs.length; sp++) {
        var sg = poolSubs[sp];
        var sgNodes = sg.nodes || [];
        var sgChecked = 0;
        for (var sk = 0; sk < sgNodes.length; sk++) {
          if (isNodeChecked(sgNodes[sk].key)) sgChecked++;
        }
        var activePill = state.picker.subFilter === sg.name;
        html +=
          '<button class="pill-filter' + (activePill ? ' active' : '') + '" type="button" data-action="set-sub-filter" data-sub-name="' + escapeHtml(sg.name) + '">' +
            '<span>' + escapeHtml(sg.displayName || sg.name) + '</span>' +
            (sg.status === 'error'
              ? '<span class="badge badge-err">失败</span>'
              : '<span>(' + sgChecked + '/' + sgNodes.length + ')</span>') +
          '</button>';
      }
      html += '</div>';
    }

    // Batch actions bar
    html +=
      '<div class="batch-bar">' +
        '<span style="font-size:12.5px;color:var(--text-muted);">当前筛选命中 <strong>' + ctx.flat.length + '</strong> 个节点</span>' +
        '<div class="batch-actions">' +
          '<button class="btn btn-sm" type="button" data-action="batch-select" data-mode="all"' + (ctx.flat.length === 0 ? ' disabled' : '') + '>全选当前结果</button>' +
          '<button class="btn btn-sm" type="button" data-action="batch-select" data-mode="none"' + (ctx.flat.length === 0 ? ' disabled' : '') + '>取消当前结果</button>' +
          '<button class="btn btn-sm" type="button" data-action="batch-select" data-mode="invert"' + (ctx.flat.length === 0 ? ' disabled' : '') + '>反选当前结果</button>' +
          (state.picker.groupMode === 'grouped'
            ? '<button class="btn btn-sm" type="button" data-action="toggle-collapse-all">展开/折叠全部</button>'
            : '') +
        '</div>' +
      '</div>';

    if (state.nodePool.loading && poolSubs.length === 0) {
      html += '<div class="loading-box">正在从订阅拉取节点列表…</div>';
    } else if (state.picker.groupMode === 'flat') {
      if (ctx.flat.length === 0) {
        html += '<div class="loading-box">没有符合当前筛选条件的节点</div>';
      } else {
        html += '<div class="sub-group"><div class="node-list">';
        for (var f = 0; f < ctx.flat.length; f++) {
          html += renderNodeRow(ctx.flat[f], true, activeExcludeRe);
        }
        html += '</div></div>';
      }
    } else if (ctx.groups.length === 0) {
      html += '<div class="loading-box">没有符合当前筛选条件的节点</div>';
    } else {
      for (var g = 0; g < ctx.groups.length; g++) {
        var grp = ctx.groups[g];
        var subInfo = grp.sub;
        var grpNodes = grp.nodes;
        var collapsed = Boolean(state.picker.collapsedSubs[subInfo.name]);
        var checkedInGroup = 0;
        for (var gn = 0; gn < grpNodes.length; gn++) {
          if (isNodeChecked(grpNodes[gn].key)) checkedInGroup++;
        }
        var allCheckedInGroup = grpNodes.length > 0 && checkedInGroup === grpNodes.length;
        var someCheckedInGroup = checkedInGroup > 0 && checkedInGroup < grpNodes.length;
        var isSubRefreshing = Boolean(state.picker.refreshingSubs[subInfo.name]);
        var isSubMode = Boolean(state.draft && state.draft.selectionMode === 'subs');
        var isFollowedSub = Boolean(isSubMode && state.draft.selectedSubs.has(subInfo.name));

        html += '<div class="sub-group">';
        html +=
          '<div class="sub-group-header' + (collapsed ? ' collapsed' : '') + '">' +
            '<div class="sub-group-left">' +
              '<input class="node-check" type="checkbox" data-action="toggle-sub-group" data-sub-name="' + escapeHtml(subInfo.name) + '"' +
                (allCheckedInGroup ? ' checked' : '') +
                (someCheckedInGroup ? ' data-indeterminate="1"' : '') +
                (grpNodes.length === 0 ? ' disabled' : '') + ' />' +
              '<div class="sub-group-title" data-action="toggle-sub-collapse" data-sub-name="' + escapeHtml(subInfo.name) + '">' +
                '<span>' + (collapsed ? '▸' : '▾') + '</span>' +
                '<span>' + escapeHtml(subInfo.displayName || subInfo.name) + '</span>' +
                '<span class="badge badge-muted">' + checkedInGroup + ' / ' + grpNodes.length + '</span>' +
                (isSubMode
                  ? (isFollowedSub
                      ? '<span class="badge badge-ok">自动跟随更新</span>'
                      : '<span class="badge badge-muted">未跟随</span>')
                  : '') +
                (subInfo.filteredOutCount > 0
                  ? '<span class="badge badge-muted" title="已被订阅排除规则自动过滤：' + escapeHtml(subInfo.excludeFilter || '') + '">已滤杂项 ' + subInfo.filteredOutCount + '</span>'
                  : '') +
                (subInfo.source === 'local' ? '<span class="badge badge-muted">本地</span>' : '') +
                (subInfo.status === 'error' ? '<span class="badge badge-err">拉取失败</span>' : '') +
              '</div>' +
            '</div>' +
            '<div class="header-actions">' +
              (isSubMode
                ? '<button class="btn btn-sm" type="button" data-action="toggle-sub-follow" data-sub-name="' + escapeHtml(subInfo.name) + '">' +
                    (isFollowedSub ? '取消跟随' : '跟随订阅') +
                  '</button>'
                : '') +
              '<button class="btn btn-sm" type="button" data-action="refresh-single-sub" data-sub-name="' + escapeHtml(subInfo.name) + '"' + (isSubRefreshing ? ' disabled' : '') + '>' +
                (isSubRefreshing ? '刷新中…' : '刷新') +
              '</button>' +
              '<button class="btn btn-sm" type="button" data-action="open-edit-sub" data-sub-name="' + escapeHtml(subInfo.name) + '">编辑订阅</button>' +
            '</div>' +
          '</div>';

        if (!collapsed) {
          if (subInfo.status === 'error') {
            html +=
              '<div class="sub-error-banner">' +
                '<span>拉取失败：' + escapeHtml(subInfo.error || '未知错误') + '（可点击右侧“编辑订阅”调整 User-Agent 或检查链接）</span>' +
                '<button class="btn btn-sm" type="button" data-action="open-edit-sub" data-sub-name="' + escapeHtml(subInfo.name) + '">去调整</button>' +
              '</div>';
          }
          if (grpNodes.length > 0) {
            html += '<div class="node-list">';
            for (var r = 0; r < grpNodes.length; r++) {
              html += renderNodeRow(grpNodes[r], false, activeExcludeRe);
            }
            html += '</div>';
          } else if (subInfo.status !== 'error') {
            html += '<div class="loading-box" style="padding:18px;">该订阅下暂无节点</div>';
          }
        }
        html += '</div>';
      }
    }

    html += '</section>';

    if (dirty) {
      html +=
        '<div class="save-bar">' +
          '<div class="save-bar-info">' +
            '<span class="save-dot"></span>' +
            '<span>当前出口 <strong>' + escapeHtml(active.name) + '</strong> 有未保存更改（已选 ' + counts.selected + ' 个节点）</span>' +
          '</div>' +
          '<div class="header-actions">' +
            '<button class="btn btn-sm" type="button" data-action="discard-export-draft"' + (state.savingExport ? ' disabled' : '') + '>撤销更改</button>' +
            '<button class="btn btn-primary btn-sm" type="button" data-action="save-export-draft"' + (state.savingExport ? ' disabled' : '') + '>' +
              (state.savingExport ? '保存中…' : '保存出口配置') +
            '</button>' +
          '</div>' +
        '</div>';
    }

    dom.mainContent.innerHTML = html;

    // Set indeterminate checkboxes & restore focus if user is typing in search
    var indetChecks = dom.mainContent.querySelectorAll('input[data-indeterminate="1"]');
    indetChecks.forEach(function (cb) {
      cb.indeterminate = true;
    });
  }

  /* -------------------- Subscriptions Pool View -------------------- */

  function renderFlowHtml(subName) {
    var entry = state.flows[subName];
    if (!entry) return '';
    if (entry.loading) {
      return '<div class="flow-box flow-muted"><span>正在获取流量信息…</span></div>';
    }
    if (entry.unavailable || !entry.data) return '';

    var f = entry.data;
    var used = Number(f.usage && f.usage.upload ? f.usage.upload : 0) + Number(f.usage && f.usage.download ? f.usage.download : 0);
    var total = Number(f.total || 0);
    var isUnlimited = total >= 1e15;
    var hasFiniteTotal = total > 0 && !isUnlimited;
    var pct = hasFiniteTotal ? Math.min(100, Math.round((used / total) * 100)) : 0;
    var barCls = pct >= 90 ? 'danger' : pct >= 75 ? 'warn' : '';

    var expireStr = '';
    var expireCls = '';
    if (f.expires) {
      var rawExp = Number(f.expires);
      var expMs = rawExp < 1e12 ? rawExp * 1000 : rawExp;
      var daysLeft = (expMs - Date.now()) / 86400000;
      if (daysLeft <= 0) {
        expireCls = ' expire-danger';
        expireStr = '已过期 (' + formatDateOnly(f.expires) + ')';
      } else {
        if (daysLeft <= 7) expireCls = ' expire-warn';
        expireStr = '到期：' + formatDateOnly(f.expires);
      }
    } else if (f.remainingDays != null) {
      expireStr = '距重置：' + f.remainingDays + ' 天';
    }

    var flowLabel = hasFiniteTotal
      ? '已用 ' + formatBytes(used) + ' / ' + formatBytes(total) + ' (' + pct + '%)'
      : isUnlimited
        ? '已用 ' + formatBytes(used) + ' · 无限流量'
        : '已用 ' + formatBytes(used);

    return (
      '<div class="flow-box">' +
        '<div class="flow-row">' +
          '<span>' + escapeHtml(flowLabel) + '</span>' +
          (expireStr ? '<span class="flow-expire' + expireCls + '">' + escapeHtml(expireStr) + '</span>' : '') +
        '</div>' +
        (hasFiniteTotal
          ? '<div class="flow-track"><div class="flow-fill ' + barCls + '" style="width:' + pct + '%"></div></div>'
          : '') +
      '</div>'
    );
  }

  function renderSubsView() {
    var poolMap = {};
    var totalPoolNodes = 0;
    var failedSubsCount = 0;
    (state.nodePool.subscriptions || []).forEach(function (s) {
      poolMap[s.name] = s;
      totalPoolNodes += Number(s.nodeCount || 0);
      if (s.status === 'error') failedSubsCount++;
    });

    var query = state.subsSearch.trim().toLowerCase();
    var list = state.subs.filter(function (s) {
      if (!query) return true;
      return (
        String(s.displayName || '').toLowerCase().indexOf(query) !== -1 ||
        String(s.name || '').toLowerCase().indexOf(query) !== -1 ||
        String(s.nodePrefix || '').toLowerCase().indexOf(query) !== -1 ||
        String(s.url || '').toLowerCase().indexOf(query) !== -1
      );
    });

    var html =
      '<div class="page-header">' +
        '<div>' +
          '<h1 class="page-title">订阅储备池</h1>' +
          '<p class="page-desc">这里存放你的所有机场订阅和自建节点，可在“统一出口”中按需勾选出口节点。</p>' +
        '</div>' +
        '<div class="header-actions">' +
          '<button class="btn" type="button" data-action="refresh-all-nodes"' + (state.nodePool.loading ? ' disabled' : '') + '>' +
            (state.nodePool.loading ? '刷新中…' : '↻ 刷新全部节点') +
          '</button>' +
          '<button class="btn btn-primary" type="button" data-action="open-add-sub">+ 添加订阅</button>' +
        '</div>' +
      '</div>' +
      '<div class="subs-toolbar">' +
        '<input id="subsSearchInput" class="input subs-search-input" type="search" placeholder="搜索订阅名称、前缀或链接…" value="' + escapeHtml(state.subsSearch) + '" />' +
        '<div class="subs-summary">' +
          '<span class="badge badge-muted">共 ' + state.subs.length + ' 条订阅</span>' +
          '<span class="badge badge-ok">在线 ' + totalPoolNodes + ' 节点</span>' +
          (failedSubsCount > 0 ? '<span class="badge badge-err">异常 ' + failedSubsCount + ' 条</span>' : '') +
        '</div>' +
      '</div>';

    if (list.length === 0) {
      html +=
        '<div class="empty-box">' +
          '<h3>' + (state.subs.length === 0 ? '储备池还是空的' : '没有匹配的订阅') + '</h3>' +
          '<p>' + (state.subs.length === 0 ? '添加你的第一个机场订阅或自建节点吧。' : '换个关键词试试。') + '</p>' +
          (state.subs.length === 0 ? '<button class="btn btn-primary" type="button" data-action="open-add-sub">+ 添加订阅</button>' : '') +
        '</div>';
      dom.mainContent.innerHTML = html;
      return;
    }

    html += '<div class="subs-grid">';
    for (var i = 0; i < list.length; i++) {
      var sub = list[i];
      var poolInfo = poolMap[sub.name];
      var isLocal = sub.source === 'local';
      var friendlyName = sub.displayName || sub.name;
      var statusBadge = !poolInfo
        ? '<span class="badge badge-muted sub-status-badge">待拉取</span>'
        : poolInfo.status === 'error'
          ? '<span class="badge badge-err sub-status-badge">拉取失败</span>'
          : '<span class="badge badge-ok sub-status-badge">' + poolInfo.nodeCount + ' 节点</span>';
      var firstUrl = (sub.url || '').split(/[\r\n]+/)[0] || '';

      html +=
        '<article class="sub-card">' +
          '<div class="sub-card-head">' +
            '<h3 class="sub-card-name" title="' + escapeHtml(friendlyName + ' (ID: ' + sub.name + ')') + '">' + escapeHtml(friendlyName) + '</h3>' +
            statusBadge +
          '</div>' +

          '<div class="sub-card-tags">' +
            '<span class="meta-pill">' + (isLocal ? '本地节点' : '远程订阅') + '</span>' +
            (sub.nodePrefix
              ? '<span class="meta-pill meta-pill-prefix" title="节点前缀：' + escapeHtml(sub.nodePrefix) + '">前缀: ' + escapeHtml(sub.nodePrefix) + '</span>'
              : '') +
            (sub.excludeFilter
              ? '<span class="meta-pill" title="排除正则：' + escapeHtml(sub.excludeFilter) + '">' +
                (poolInfo && poolInfo.filteredOutCount > 0 ? '已滤 ' + poolInfo.filteredOutCount + ' 杂项' : '已配过滤') +
                '</span>'
              : '') +
          '</div>' +

          (isLocal
            ? (function () {
                if (poolInfo && poolInfo.status === 'ok' && Array.isArray(poolInfo.nodes) && poolInfo.nodes.length > 0) {
                  var previewNames = poolInfo.nodes
                    .slice(0, 3)
                    .map(function (n) {
                      return n.originalName || n.name || '(未命名)';
                    })
                    .join('、');
                  var suffix = poolInfo.nodes.length > 3 ? ' 等 ' + poolInfo.nodes.length + ' 个节点' : '';
                  return '<div class="sub-url-preview" title="' + escapeHtml(previewNames + suffix) + '">节点：' + escapeHtml(previewNames + suffix) + '</div>';
                }
                return '<div class="sub-url-preview mono">本地节点（' + (sub.content ? sub.content.split(/\r?\n/).filter(Boolean).length : 0) + ' 行）</div>';
              })()
            : '<div class="sub-url-preview sub-url-copy mono" title="点击复制订阅链接：' + escapeHtml(firstUrl) + '" data-action="copy-text" data-copy="' + escapeHtml(firstUrl) + '" data-copy-msg="已复制订阅链接">' +
                escapeHtml(firstUrl || '未填写链接') +
              '</div>') +

          (poolInfo && poolInfo.status === 'error'
            ? '<div class="sub-card-err">拉取失败：' + escapeHtml(poolInfo.error || '未知错误') + '</div>'
            : '') +

          renderFlowHtml(sub.name) +

          '<div class="sub-card-actions">' +
            '<button class="btn btn-primary btn-sm" type="button" data-action="pick-sub-in-export" data-sub-name="' + escapeHtml(sub.name) + '">去出口勾选</button>' +
            '<button class="btn btn-sm" type="button" data-action="preview-sub-nodes" data-sub-name="' + escapeHtml(sub.name) + '">预览</button>' +
            '<button class="btn btn-sm" type="button" data-action="open-edit-sub" data-sub-name="' + escapeHtml(sub.name) + '">编辑</button>' +
            '<button class="btn btn-sm btn-danger-outline btn-push-right" type="button" data-action="delete-sub" data-sub-name="' + escapeHtml(sub.name) + '">删除</button>' +
          '</div>' +
        '</article>';
    }
    html += '</div>';

    dom.mainContent.innerHTML = html;
  }

  /* -------------------- Account View -------------------- */

  function renderAccountView() {
    var user = state.user || {};
    var legacyLinks = getLegacyLinks();
    var nativePrefix = location.origin + '/u/' + (user.subKey || '');

    var html =
      '<div class="page-header">' +
        '<div>' +
          '<h1 class="page-title">账户与安全</h1>' +
          '<p class="page-desc">查看当前账号密钥、修改登录密码，及管理历史单项分享链接。</p>' +
        '</div>' +
      '</div>' +

      '<section class="card">' +
        '<div class="card-title-row"><h2 class="card-title">当前账号信息</h2></div>' +
        '<div class="form-grid-2">' +
          '<div><span style="color:var(--text-muted);font-size:12px;">用户名</span><div class="mono" style="font-weight:700;">' + escapeHtml(user.username || '-') + '</div></div>' +
          '<div><span style="color:var(--text-muted);font-size:12px;">显示名称 / 角色</span><div style="font-weight:700;">' + escapeHtml(user.displayName || user.username || '-') + ' · ' + (user.role === 'admin' ? '管理员' : '普通用户') + '</div></div>' +
        '</div>' +
        '<div style="margin-top:14px;">' +
          '<span style="color:var(--text-muted);font-size:12px;">专属订阅前缀（仅用于客户端拉取单订阅 /download/...）</span>' +
          '<div class="export-url-box">' +
            '<span class="export-url-text mono">' + escapeHtml(nativePrefix) + '</span>' +
            '<button class="btn btn-sm" type="button" data-action="copy-text" data-copy="' + escapeHtml(nativePrefix) + '">复制前缀</button>' +
            '<button class="btn btn-sm btn-danger-outline" type="button" data-action="rotate-subkey">重置订阅密钥</button>' +
          '</div>' +
        '</div>' +
      '</section>' +

      '<section class="card">' +
        '<div class="card-title-row">' +
          '<h2 class="card-title">Telegram 订阅预警通知</h2>' +
          '<span class="badge ' + (state.notify && state.notify.enabled ? 'badge-ok' : 'badge-muted') + '">' +
            (state.notify && state.notify.enabled ? '已启用定时巡检' : '未启用') +
          '</span>' +
        '</div>' +
        renderTelegramNotifyCardBody() +
      '</section>' +

      '<section class="card">' +
        '<div class="card-title-row"><h2 class="card-title">修改登录密码</h2></div>' +
        '<form id="passwordForm" style="max-width:420px;">' +
          '<div class="field"><label>当前密码</label><input class="input" type="password" name="currentPassword" required autocomplete="current-password" /></div>' +
          '<div class="field"><label>新密码（至少 6 位）</label><input class="input" type="password" name="newPassword" required minlength="6" autocomplete="new-password" /></div>' +
          '<div class="field"><label>确认新密码</label><input class="input" type="password" name="confirmPassword" required minlength="6" autocomplete="new-password" /></div>' +
          '<button class="btn btn-primary" type="submit">保存新密码</button>' +
        '</form>' +
      '</section>';

    if (legacyLinks.length > 0) {
      html +=
        '<section class="card">' +
          '<div class="card-title-row"><h2 class="card-title">其他自定义链接（单项订阅 / 组合 / 文件）</h2></div>' +
          '<div class="table-wrap"><table><thead><tr><th>名称</th><th>来源</th><th>链接</th><th>状态</th><th>操作</th></tr></thead><tbody>';
      for (var i = 0; i < legacyLinks.length; i++) {
        var lk = legacyLinks[i];
        var fullUrl = location.origin + '/s/' + lk.token + (lk.target ? '/' + encodeURIComponent(lk.target) : '');
        html +=
          '<tr>' +
            '<td><strong>' + escapeHtml(lk.name) + '</strong></td>' +
            '<td>' + escapeHtml(lk.sourceType) + ': ' + escapeHtml(lk.sourceName || '-') + '</td>' +
            '<td class="mono" style="font-size:12px;">' + escapeHtml(fullUrl) + '</td>' +
            '<td><span class="badge ' + (lk.enabled ? 'badge-ok' : 'badge-err') + '">' + (lk.enabled ? '启用' : '停用') + '</span></td>' +
            '<td>' +
              '<button class="btn btn-sm" type="button" data-action="copy-text" data-copy="' + escapeHtml(fullUrl) + '">复制</button> ' +
              '<button class="btn btn-sm btn-danger-outline" type="button" data-action="delete-export" data-link-id="' + escapeHtml(lk.id) + '">删除</button>' +
            '</td>' +
          '</tr>';
      }
      html += '</tbody></table></div></section>';
    }

    dom.mainContent.innerHTML = html;
  }

  function renderTelegramNotifyCardBody() {
    if (state.notifyLoading && !state.notify) {
      return '<div class="loading-box" style="padding:18px;">正在加载通知配置…</div>';
    }
    var n = state.notify || {
      enabled: false,
      hasBotToken: false,
      botTokenMasked: '',
      chatId: '',
      apiBaseUrl: 'https://api.telegram.org',
      proxy: '',
      trafficThresholdPct: 85,
      expireWarningDays: 3,
      alertOnFetchError: false,
      checkIntervalMinutes: 360,
      cooldownHours: 24,
      lastCheckAt: null,
      lastSummary: null,
    };

    var intervals = [
      { value: 60, label: '每 1 小时' },
      { value: 180, label: '每 3 小时' },
      { value: 360, label: '每 6 小时（推荐）' },
      { value: 720, label: '每 12 小时' },
      { value: 1440, label: '每 24 小时' },
    ];
    var intervalOpts = intervals
      .map(function (item) {
        return '<option value="' + item.value + '"' + (Number(n.checkIntervalMinutes) === item.value ? ' selected' : '') + '>' + item.label + '</option>';
      })
      .join('');

    var cooldowns = [
      { value: 6, label: '6 小时' },
      { value: 12, label: '12 小时' },
      { value: 24, label: '24 小时（推荐）' },
      { value: 72, label: '72 小时' },
    ];
    var cooldownOpts = cooldowns
      .map(function (item) {
        return '<option value="' + item.value + '"' + (Number(n.cooldownHours) === item.value ? ' selected' : '') + '>' + item.label + '</option>';
      })
      .join('');

    var summaryHtml = '';
    if (n.lastCheckAt) {
      var sm = n.lastSummary || {};
      summaryHtml =
        '<div style="padding:10px 12px;border-radius:10px;background:var(--bg-subtle);border:1px solid var(--border);margin-bottom:14px;font-size:12.5px;">' +
          '<div><strong>最近巡检：</strong>' + escapeHtml(formatTimestamp(n.lastCheckAt)) +
            ' · 检查 ' + Number(sm.checkedSubs || 0) + ' 条订阅' +
            ' · 触发 ' + Number(sm.alertsFound || 0) + ' 项预警' +
            ' · 已推送 ' + Number(sm.alertsSent || 0) + ' 项' +
            (sm.skippedCooldown ? '（冷却跳过 ' + sm.skippedCooldown + ' 项）' : '') +
          '</div>' +
          (sm.error ? '<div style="color:var(--danger);margin-top:4px;">上次发送失败：' + escapeHtml(sm.error) + '</div>' : '') +
        '</div>';
    }

    return (
      '<p class="field-hint" style="margin:0 0 12px;">后台会定期检查名下订阅的已用流量与到期时间，达到阈值后自动发送 Telegram 提醒（同类告警在冷却期内只发一次，续费或流量重置后自动恢复）。</p>' +
      summaryHtml +
      '<form id="telegramNotifyForm">' +
        '<div class="field" style="display:flex;align-items:center;gap:8px;">' +
          '<input type="checkbox" id="tgEnabledChk" name="enabled" style="width:16px;height:16px;"' + (n.enabled ? ' checked' : '') + ' />' +
          '<label for="tgEnabledChk" style="margin:0;font-weight:600;">启用后台定时巡检与 Telegram 预警</label>' +
        '</div>' +
        '<div class="form-grid-2">' +
          '<div class="field">' +
            '<label>Bot Token' + (n.hasBotToken ? ' <span class="badge badge-ok">已保存 ' + escapeHtml(n.botTokenMasked) + '</span>' : '') + '</label>' +
            '<div style="display:flex;gap:6px;">' +
              '<input class="input mono" type="password" name="botToken" placeholder="' + (n.hasBotToken ? '留空保持当前已保存的 Token' : '从 @BotFather 获取，如 123456:ABC...') + '" autocomplete="off" />' +
              (n.hasBotToken ? '<button class="btn btn-sm btn-danger-outline" type="button" data-action="clear-tg-token"' + (state.notifyBusy ? ' disabled' : '') + '>清除</button>' : '') +
            '</div>' +
          '</div>' +
          '<div class="field">' +
            '<label>Chat ID</label>' +
            '<input class="input mono" name="chatId" placeholder="你的用户 ID 或群组 ID（如 123456789 / -100...）" value="' + escapeHtml(n.chatId || '') + '" />' +
          '</div>' +
        '</div>' +
        '<div class="form-grid-2">' +
          '<div class="field">' +
            '<label>流量预警阈值（%）</label>' +
            '<input class="input" type="number" name="trafficThresholdPct" min="0" max="100" value="' + Number(n.trafficThresholdPct ?? 85) + '" />' +
            '<div class="field-hint">已用流量达到该百分比时预警；填 0 关闭流量预警</div>' +
          '</div>' +
          '<div class="field">' +
            '<label>到期提前提醒（天）</label>' +
            '<input class="input" type="number" name="expireWarningDays" min="0" max="365" value="' + Number(n.expireWarningDays ?? 3) + '" />' +
            '<div class="field-hint">距离到期剩余天数小于等于该值时提醒；填 0 关闭</div>' +
          '</div>' +
        '</div>' +
        '<div class="form-grid-2">' +
          '<div class="field">' +
            '<label>巡检周期</label>' +
            '<select class="select" name="checkIntervalMinutes">' + intervalOpts + '</select>' +
          '</div>' +
          '<div class="field">' +
            '<label>同类告警冷却时间</label>' +
            '<select class="select" name="cooldownHours">' + cooldownOpts + '</select>' +
          '</div>' +
        '</div>' +
        '<div class="field" style="display:flex;align-items:center;gap:8px;">' +
          '<input type="checkbox" id="tgFetchErrChk" name="alertOnFetchError" style="width:16px;height:16px;"' + (n.alertOnFetchError ? ' checked' : '') + ' />' +
          '<label for="tgFetchErrChk" style="margin:0;font-weight:500;">远程订阅流量拉取异常时也发送提醒</label>' +
        '</div>' +
        '<details class="advanced-box">' +
          '<summary>高级设置（反代 API 地址 / 代理）</summary>' +
          '<div class="form-grid-2">' +
            '<div class="field">' +
              '<label>Telegram API 地址</label>' +
              '<input class="input mono" name="apiBaseUrl" placeholder="https://api.telegram.org" value="' + escapeHtml(n.apiBaseUrl || 'https://api.telegram.org') + '" />' +
            '</div>' +
            '<div class="field">' +
              '<label>代理地址（可选，若服务器直连不通 TG）</label>' +
              '<input class="input mono" name="proxy" placeholder="http://127.0.0.1:7890 或 socks5://..." value="' + escapeHtml(n.proxy || '') + '" />' +
            '</div>' +
          '</div>' +
        '</details>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px;">' +
          '<button class="btn btn-primary" type="submit"' + (state.notifyBusy ? ' disabled' : '') + '>保存通知配置</button>' +
          '<button class="btn" type="button" data-action="test-telegram-notify"' + (state.notifyBusy ? ' disabled' : '') + '>发送测试消息</button>' +
          '<button class="btn" type="button" data-action="run-notify-check"' + (state.notifyBusy ? ' disabled' : '') + '>立即巡检一次</button>' +
        '</div>' +
      '</form>'
    );
  }

  /* -------------------- Admin View -------------------- */

  function renderAdminView() {
    if (!state.user || state.user.role !== 'admin') {
      dom.mainContent.innerHTML = '<div class="card">仅管理员可访问此页面。</div>';
      return;
    }

    var html =
      '<div class="page-header">' +
        '<div>' +
          '<h1 class="page-title">用户管理</h1>' +
          '<p class="page-desc">创建与管理多用户账号。每位用户的订阅储备池与统一出口完全隔离。</p>' +
        '</div>' +
        '<div class="header-actions">' +
          '<button class="btn" type="button" data-action="reload-admin-users">↻ 刷新列表</button>' +
          '<button class="btn btn-primary" type="button" data-action="open-create-user">+ 新建用户</button>' +
        '</div>' +
      '</div>';

    if (state.adminLoading && state.adminUsers.length === 0) {
      html += '<div class="card"><div class="loading-box">正在加载用户列表…</div></div>';
      dom.mainContent.innerHTML = html;
      return;
    }

    html +=
      '<section class="card"><div class="table-wrap"><table>' +
        '<thead><tr><th>用户名</th><th>显示名称</th><th>角色</th><th>状态</th><th>订阅 / 出口数</th><th>最近登录</th><th>操作</th></tr></thead>' +
        '<tbody>';

    for (var i = 0; i < state.adminUsers.length; i++) {
      var u = state.adminUsers[i];
      var stats = u.stats || {};
      var isSelf = state.user && u.id === state.user.id;
      html +=
        '<tr>' +
          '<td class="mono"><strong>' + escapeHtml(u.username) + '</strong></td>' +
          '<td>' + escapeHtml(u.displayName || u.username) + '</td>' +
          '<td>' + (u.role === 'admin' ? '<span class="badge badge-ok">管理员</span>' : '<span class="badge badge-muted">用户</span>') + '</td>' +
          '<td>' + (u.disabled ? '<span class="badge badge-err">已禁用</span>' : '<span class="badge badge-ok">正常</span>') + '</td>' +
          '<td>' + Number(stats.subs || 0) + ' 订阅 / ' + Number(stats.links || 0) + ' 出口</td>' +
          '<td>' + escapeHtml(formatTimestamp(u.lastLoginAt)) + '</td>' +
          '<td>' +
            '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
              '<button class="btn btn-sm" type="button" data-action="open-edit-user" data-user-id="' + escapeHtml(u.id) + '">改密/编辑</button>' +
              '<button class="btn btn-sm" type="button" data-action="admin-rotate-key" data-user-id="' + escapeHtml(u.id) + '">重置密钥</button>' +
              (!isSelf && u.role !== 'admin'
                ? '<button class="btn btn-sm" type="button" data-action="admin-toggle-disable" data-user-id="' + escapeHtml(u.id) + '">' + (u.disabled ? '启用' : '禁用') + '</button>' +
                  '<button class="btn btn-sm btn-danger-outline" type="button" data-action="admin-delete-user" data-user-id="' + escapeHtml(u.id) + '">删除</button>'
                : '') +
            '</div>' +
          '</td>' +
        '</tr>';
    }

    html += '</tbody></table></div></section>';
    dom.mainContent.innerHTML = html;
  }

  function renderCurrentView() {
    updateShellChrome();
    if (state.view === 'export') renderExportView();
    else if (state.view === 'subs') renderSubsView();
    else if (state.view === 'account') renderAccountView();
    else if (state.view === 'admin') renderAdminView();
  }

  /* -------------------- Modals -------------------- */

  function openModal(innerHtml, wide) {
    dom.modalRoot.innerHTML =
      '<div class="modal-card' + (wide ? ' wide' : '') + '">' + innerHtml + '</div>';
    dom.modalRoot.classList.remove('hidden');
  }

  function closeModal() {
    state.localEditor = null;
    dom.modalRoot.classList.add('hidden');
    dom.modalRoot.innerHTML = '';
  }

  function openExportModal(existingLink) {
    var isEdit = Boolean(existingLink);
    var currentTarget = existingLink ? existingLink.target || '' : '';
    var currentExp = existingLink && existingLink.expiresAt ? new Date(existingLink.expiresAt).toISOString().slice(0, 16) : '';
    var currentMode = existingLink ? normalizeClientSelectionMode(existingLink.selectionMode) : 'subs';

    var targetOptions = ['', 'ClashMeta', 'sing-box', 'Shadowrocket', 'Surge', 'Loon', 'Stash', 'QuantumultX', 'URI', 'JSON'];
    var optsHtml = '';
    for (var i = 0; i < targetOptions.length; i++) {
      var val = targetOptions[i];
      var label = val === '' ? '不固定（根据客户端 User-Agent 自动识别）' : val;
      optsHtml += '<option value="' + escapeHtml(val) + '"' + (currentTarget === val ? ' selected' : '') + '>' + escapeHtml(label) + '</option>';
    }

    openModal(
      '<div class="modal-header">' +
        '<h3>' + (isEdit ? '编辑统一出口配置' : '新建统一出口') + '</h3>' +
        '<button class="icon-btn" type="button" data-action="close-modal">✕</button>' +
      '</div>' +
      '<form id="exportLinkForm">' +
        '<input type="hidden" name="linkId" value="' + escapeHtml(existingLink ? existingLink.id : '') + '" />' +
        '<div class="field">' +
          '<label>出口名称</label>' +
          '<input class="input" name="name" required placeholder="例如：自用统一出口 / 手机常用" value="' + escapeHtml(existingLink ? existingLink.name : '自用统一出口') + '" />' +
        '</div>' +
        '<div class="field">' +
          '<label>默认输出格式</label>' +
          '<select class="select" name="target">' + optsHtml + '</select>' +
        '</div>' +
        '<div class="field">' +
          '<label>全局排除节点（正则，可选，对所有订阅生效）</label>' +
          '<input class="input mono" id="exportExcludeFilterInput" name="excludeFilter" placeholder="例如：流量|套餐|官网|切换|重置（留空不过滤）" value="' + escapeHtml(existingLink ? existingLink.excludeFilter || '' : '') + '" />' +
          '<div class="client-chips" style="margin-top:6px;">' +
            '<button class="chip-btn" type="button" data-action="fill-export-exclude" data-preset="common">填入常见杂项规则</button>' +
            '<button class="chip-btn" type="button" data-action="fill-export-exclude" data-preset="clear">清空</button>' +
          '</div>' +
          '<div class="field-hint">匹配原始节点名称（不区分大小写），导出统一链接时自动跳过命中节点，配合“全量排除”模式最好用。</div>' +
        '</div>' +
        (!isEdit
          ? '<div class="field">' +
              '<label>节点筛选模式</label>' +
              '<select class="select" name="selectionMode">' +
                '<option value="subs"' + (currentMode === 'subs' ? ' selected' : '') + '>按订阅同步（推荐：勾选订阅自动跟更新，也可单选/排除节点）</option>' +
                '<option value="selected"' + (currentMode === 'selected' ? ' selected' : '') + '>自选节点（只导出勾选的节点）</option>' +
                '<option value="all"' + (currentMode === 'all' ? ' selected' : '') + '>全量排除（导出全部订阅，仅跳过取消勾选的）</option>' +
              '</select>' +
            '</div>'
          : '') +
        '<div class="field">' +
          '<label>过期时间（可选，留空表示永久有效）</label>' +
          '<input class="input" type="datetime-local" name="expiresAt" value="' + escapeHtml(currentExp) + '" />' +
        '</div>' +
        (isEdit
          ? '<div class="field" style="display:flex;align-items:center;gap:8px;">' +
              '<input type="checkbox" id="rotateTokenChk" name="rotateToken" style="width:16px;height:16px;" />' +
              '<label for="rotateTokenChk" style="margin:0;font-weight:500;">同时重新生成随机链接（旧链接会立即失效）</label>' +
            '</div>'
          : '') +
        '<div class="modal-footer">' +
          '<button class="btn" type="button" data-action="close-modal">取消</button>' +
          '<button class="btn btn-primary" type="submit">' + (isEdit ? '保存配置' : '立即创建') + '</button>' +
        '</div>' +
      '</form>',
    );
  }

  function formatPrefixPreviewText(prefix) {
    return prefix ? '效果预览：' + prefix + '香港 01' : '当前保持原始节点名称';
  }

  function updateSubPrefixPreview() {
    var input = document.getElementById('subNodePrefixInput');
    var preview = document.getElementById('subPrefixPreview');
    var prefix = input ? input.value || '' : '';
    if (preview) {
      preview.textContent = formatPrefixPreviewText(prefix);
    }
    var prefixEls = document.querySelectorAll('#localNodeEditorRoot .local-node-prefix');
    prefixEls.forEach(function (el) {
      el.textContent = prefix;
      el.classList.toggle('hidden', !prefix);
    });
  }

  /* -------------------- Local Node Visual Editor -------------------- */

  function nextLocalNodeItemId() {
    localNodeItemSeq += 1;
    return 'ln-' + localNodeItemSeq;
  }

  function initLocalEditor(rawContent) {
    var text = String(rawContent || '');
    state.localEditor = {
      mode: 'visual',
      loading: false,
      adding: false,
      savingEdit: false,
      error: null,
      originalContent: text,
      rawDraft: text,
      dirty: false,
      items: [],
      invalidLines: [],
      search: '',
      showAdder: !text.trim(),
      adderText: '',
      adderError: '',
      editingId: null,
      editName: '',
      editRaw: '',
      editOrigName: '',
      editOrigRaw: '',
      editError: '',
      requestSeq: 0,
    };
    return state.localEditor;
  }

  function serializeLocalEditorContent(ed) {
    if (!ed) return '';
    var lines = [];
    for (var i = 0; i < ed.items.length; i++) {
      if (ed.items[i] && ed.items[i].raw) lines.push(ed.items[i].raw);
    }
    for (var j = 0; j < ed.invalidLines.length; j++) {
      if (ed.invalidLines[j] && ed.invalidLines[j].raw) lines.push(ed.invalidLines[j].raw);
    }
    return lines.join('\n');
  }

  function getLocalEditorCurrentContent() {
    var ed = state.localEditor;
    if (!ed) return '';
    if (ed.mode === 'raw') {
      var ta = document.getElementById('localNodeRawTextarea');
      return ta ? ta.value : ed.rawDraft;
    }
    if (!ed.dirty) {
      return ed.originalContent;
    }
    return serializeLocalEditorContent(ed);
  }

  async function parseLocalContentIntoEditor(rawContent, opts) {
    var ed = state.localEditor;
    if (!ed) return;
    var text = String(rawContent || '');
    var seq = ++ed.requestSeq;
    ed.loading = true;
    ed.error = null;
    ed.editingId = null;
    ed.editError = '';
    renderLocalNodeEditor();

    if (!text.trim()) {
      ed.loading = false;
      ed.items = [];
      ed.invalidLines = [];
      ed.showAdder = true;
      renderLocalNodeEditor();
      return;
    }

    try {
      var parsed = await apiFetch('/auth/api/local-nodes/parse', {
        method: 'POST',
        body: { content: text },
      });
      if (state.localEditor !== ed || ed.requestSeq !== seq) return;
      var parsedItems = Array.isArray(parsed && parsed.items) ? parsed.items : [];
      var invalidLines = Array.isArray(parsed && parsed.invalidLines) ? parsed.invalidLines : [];
      ed.items = parsedItems.map(function (item) {
        return Object.assign({}, item, { id: nextLocalNodeItemId(), isNew: false });
      });
      ed.invalidLines = invalidLines;
      ed.loading = false;
      ed.error = null;
      if (opts && opts.isInitial) {
        ed.showAdder = ed.items.length === 0;
      } else if (ed.items.length === 0) {
        ed.showAdder = true;
      }
      renderLocalNodeEditor();
    } catch (err) {
      if (state.localEditor !== ed || ed.requestSeq !== seq) return;
      ed.loading = false;
      ed.error = err.message || '解析节点失败';
      renderLocalNodeEditor();
    }
  }

  async function appendLocalNodesFromAdder(opts) {
    var ed = state.localEditor;
    if (!ed || ed.adding) return { ok: false, added: 0, hasInvalid: false };
    var adderTa = document.getElementById('localNodeAdderInput');
    var rawText = adderTa ? adderTa.value : ed.adderText;
    ed.adderText = rawText;

    if (!rawText || !rawText.trim()) {
      ed.adderError = '请先粘贴要新增的节点链接或配置';
      renderLocalNodeEditor();
      return { ok: false, added: 0, hasInvalid: false };
    }

    ed.adding = true;
    ed.adderError = '';
    renderLocalNodeEditor();

    try {
      var parsed = await apiFetch('/auth/api/local-nodes/parse', {
        method: 'POST',
        body: { content: rawText },
      });
      if (state.localEditor !== ed) return { ok: false, added: 0, hasInvalid: false };

      var parsedItems = Array.isArray(parsed && parsed.items) ? parsed.items : [];
      var invalidLines = Array.isArray(parsed && parsed.invalidLines) ? parsed.invalidLines : [];
      ed.adding = false;

      if (parsedItems.length === 0) {
        ed.adderError = '未能解析出有效节点，请检查粘贴的链接或格式（支持 URI / Clash YAML / Base64 / Surge / Loon / QX）';
        renderLocalNodeEditor();
        return { ok: false, added: 0, hasInvalid: true };
      }

      parsedItems.forEach(function (item) {
        ed.items.push(Object.assign({}, item, { id: nextLocalNodeItemId(), isNew: true }));
      });
      ed.dirty = true;
      ed.rawDraft = serializeLocalEditorContent(ed);

      if (invalidLines.length > 0) {
        ed.adderText = invalidLines
          .map(function (l) {
            return l.raw;
          })
          .join('\n');
        ed.adderError =
          '已成功添加 ' + parsedItems.length + ' 个节点，但有 ' + invalidLines.length + ' 行无法识别，已保留在上方输入框供检查';
        ed.showAdder = true;
      } else {
        ed.adderText = '';
        ed.adderError = '';
        ed.showAdder = false;
      }

      renderLocalNodeEditor();
      var listEl = document.getElementById('localNodeListScroll');
      if (listEl) listEl.scrollTop = listEl.scrollHeight;

      if (!opts || !opts.silentToast) {
        showToast('已新增 ' + parsedItems.length + ' 个节点，点击底部“保存并拉取节点”生效', 'ok');
      }
      return { ok: true, added: parsedItems.length, hasInvalid: invalidLines.length > 0 };
    } catch (err) {
      if (state.localEditor !== ed) return { ok: false, added: 0, hasInvalid: false };
      ed.adding = false;
      ed.adderError = '解析失败：' + (err.message || err);
      renderLocalNodeEditor();
      return { ok: false, added: 0, hasInvalid: true };
    }
  }

  function startEditLocalNode(itemId) {
    var ed = state.localEditor;
    if (!ed) return;
    var target = ed.items.find(function (item) {
      return item.id === itemId;
    });
    if (!target) return;
    ed.editingId = target.id;
    ed.editName = target.name || '';
    ed.editRaw = target.raw || '';
    ed.editOrigName = target.name || '';
    ed.editOrigRaw = target.raw || '';
    ed.editError = '';
    renderLocalNodeEditor();
    var nameInput = document.getElementById('localNodeEditName');
    if (nameInput) {
      nameInput.focus();
      nameInput.select();
    }
  }

  function cancelEditLocalNode() {
    var ed = state.localEditor;
    if (!ed) return;
    ed.editingId = null;
    ed.editName = '';
    ed.editRaw = '';
    ed.editOrigName = '';
    ed.editOrigRaw = '';
    ed.editError = '';
    renderLocalNodeEditor();
  }

  async function commitLocalNodeEdit() {
    var ed = state.localEditor;
    if (!ed || !ed.editingId || ed.savingEdit) return false;
    var idx = ed.items.findIndex(function (item) {
      return item.id === ed.editingId;
    });
    if (idx < 0) {
      cancelEditLocalNode();
      return true;
    }

    var nameEl = document.getElementById('localNodeEditName');
    var rawEl = document.getElementById('localNodeEditRaw');
    var newName = String(nameEl ? nameEl.value : ed.editName).trim();
    var newRaw = String(rawEl ? rawEl.value : ed.editRaw).trim();
    ed.editName = newName;
    ed.editRaw = newRaw;

    var nameChanged = newName !== String(ed.editOrigName || '').trim();
    var rawChanged = newRaw !== String(ed.editOrigRaw || '').trim();

    if (!nameChanged && !rawChanged) {
      cancelEditLocalNode();
      return true;
    }
    if (!newRaw) {
      ed.editError = '原始节点内容不能为空（如需移除请点击删除）';
      renderLocalNodeEditor();
      return false;
    }

    ed.savingEdit = true;
    ed.editError = '';
    renderLocalNodeEditor();

    try {
      var prevIsNew = Boolean(ed.items[idx].isNew);
      if (rawChanged) {
        var parsed = await apiFetch('/auth/api/local-nodes/parse', {
          method: 'POST',
          body: { content: newRaw },
        });
        if (state.localEditor !== ed) return false;
        var parsedItems = Array.isArray(parsed && parsed.items) ? parsed.items : [];
        if (parsedItems.length === 0) {
          ed.savingEdit = false;
          ed.editError = '修改后的节点内容无法解析，请检查格式';
          renderLocalNodeEditor();
          return false;
        }

        if (parsedItems.length === 1) {
          var updatedItem = parsedItems[0];
          if (nameChanged && newName && updatedItem.name !== newName) {
            var renamedRes = await apiFetch('/auth/api/local-nodes/rename', {
              method: 'POST',
              body: { raw: updatedItem.raw, name: newName },
            });
            if (state.localEditor !== ed) return false;
            if (renamedRes && renamedRes.item) {
              updatedItem = renamedRes.item;
            }
          }
          ed.items[idx] = Object.assign({}, updatedItem, {
            id: ed.items[idx].id,
            isNew: prevIsNew,
          });
        } else {
          var replacements = parsedItems.map(function (item) {
            return Object.assign({}, item, { id: nextLocalNodeItemId(), isNew: true });
          });
          ed.items.splice.apply(ed.items, [idx, 1].concat(replacements));
        }
      } else {
        if (!newName) {
          ed.savingEdit = false;
          ed.editError = '节点名称不能为空';
          renderLocalNodeEditor();
          return false;
        }
        var renameRes = await apiFetch('/auth/api/local-nodes/rename', {
          method: 'POST',
          body: { raw: ed.editOrigRaw, name: newName },
        });
        if (state.localEditor !== ed) return false;
        if (renameRes && renameRes.item) {
          ed.items[idx] = Object.assign({}, renameRes.item, {
            id: ed.items[idx].id,
            isNew: prevIsNew,
          });
        }
      }

      ed.dirty = true;
      ed.rawDraft = serializeLocalEditorContent(ed);
      ed.savingEdit = false;
      ed.editingId = null;
      ed.editError = '';
      renderLocalNodeEditor();
      showToast('节点修改已应用，点击底部“保存并拉取节点”生效', 'ok');
      return true;
    } catch (err) {
      if (state.localEditor !== ed) return false;
      ed.savingEdit = false;
      ed.editError = err.message || '更新节点失败';
      renderLocalNodeEditor();
      return false;
    }
  }

  function renderLocalNodeEditor() {
    var root = document.getElementById('localNodeEditorRoot');
    var ed = state.localEditor;
    if (!root || !ed) return;

    var prefixInput = document.getElementById('subNodePrefixInput');
    var currentPrefix = prefixInput ? prefixInput.value || '' : '';

    var barHtml =
      '<div class="local-editor-bar">' +
        '<div class="local-editor-title">' +
          '<label>本地节点列表</label>' +
          '<span class="badge ' + (ed.items.length > 0 ? 'badge-ok' : 'badge-muted') + '">' +
            (ed.loading ? '解析中…' : ed.items.length + ' 个节点') +
          '</span>' +
          (ed.dirty ? '<span class="badge badge-warn">有未保存修改</span>' : '') +
        '</div>' +
        '<div class="local-editor-controls">' +
          (ed.mode === 'visual'
            ? '<button class="btn btn-primary btn-sm" type="button" data-action="local-toggle-adder">' +
                (ed.showAdder ? '收起新增' : '+ 新增节点') +
              '</button>'
            : '') +
          '<div class="local-mode-switch">' +
            '<button class="local-mode-btn' + (ed.mode === 'visual' ? ' active' : '') + '" type="button" data-action="local-switch-mode" data-mode="visual">可视化列表</button>' +
            '<button class="local-mode-btn' + (ed.mode === 'raw' ? ' active' : '') + '" type="button" data-action="local-switch-mode" data-mode="raw">源码模式</button>' +
          '</div>' +
        '</div>' +
      '</div>';

    if (ed.mode === 'raw') {
      root.innerHTML =
        barHtml +
        '<textarea class="textarea mono" id="localNodeRawTextarea" name="content" style="min-height:180px;" placeholder="vless://...&#10;vmess://...&#10;ss://...">' +
          escapeHtml(ed.rawDraft) +
        '</textarea>' +
        '<div class="field-hint">源码模式支持直接粘贴/编辑 URI、Clash YAML、Base64、Surge/Loon/QX，切回“可视化列表”会自动解析展示。</div>';
      return;
    }

    var bodyHtml = '';

    if (ed.showAdder) {
      bodyHtml +=
        '<div class="local-node-adder">' +
          '<div class="local-node-adder-head">' +
            '<span class="local-node-adder-title">+ 新增节点（追加到当前订阅）</span>' +
            (ed.items.length > 0
              ? '<button class="btn btn-sm" type="button" data-action="local-toggle-adder">收起</button>'
              : '') +
          '</div>' +
          '<textarea class="textarea mono" id="localNodeAdderInput" style="min-height:88px;" placeholder="粘贴一个或多个节点（支持 vmess://、vless://、ss://、trojan://、hy2://、Clash YAML、Base64 等）">' +
            escapeHtml(ed.adderText) +
          '</textarea>' +
          (ed.adderError ? '<div class="local-inline-err">' + escapeHtml(ed.adderError) + '</div>' : '') +
          '<div class="local-node-adder-actions">' +
            '<span class="field-hint" style="margin:0;">新增后会自动解析名称与协议并追加到下方列表</span>' +
            '<button class="btn btn-primary btn-sm" type="button" data-action="local-add-nodes"' + (ed.adding ? ' disabled' : '') + '>' +
              (ed.adding ? '解析添加中…' : '解析并添加到列表') +
            '</button>' +
          '</div>' +
        '</div>';
    }

    if (ed.loading) {
      bodyHtml +=
        '<div class="local-node-list"><div class="local-node-empty">正在解析已有节点名称与协议信息…</div></div>';
    } else if (ed.error) {
      bodyHtml +=
        '<div class="local-inline-err" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">' +
          '<span>节点解析失败：' + escapeHtml(ed.error) + '</span>' +
          '<div style="display:flex;gap:6px;">' +
            '<button class="btn btn-sm" type="button" data-action="local-retry-parse">重试解析</button>' +
            '<button class="btn btn-sm" type="button" data-action="local-switch-mode" data-mode="raw">切到源码模式</button>' +
          '</div>' +
        '</div>';
    } else if (ed.items.length === 0) {
      bodyHtml +=
        '<div class="local-node-list"><div class="local-node-empty">当前还没有节点，请在上方粘贴节点链接并点击“解析并添加到列表”。</div></div>';
    } else {
      if (ed.items.length >= 5) {
        bodyHtml +=
          '<div class="local-node-search-row">' +
            '<input id="localNodeSearchInput" class="input" type="search" placeholder="筛选已有节点（名称、地址或协议）…" value="' + escapeHtml(ed.search) + '" />' +
          '</div>';
      }

      var q = String(ed.search || '').trim().toLowerCase();
      var visibleItems = [];
      for (var i = 0; i < ed.items.length; i++) {
        var it = ed.items[i];
        if (
          !q ||
          String(it.name || '').toLowerCase().indexOf(q) !== -1 ||
          String(it.server || '').toLowerCase().indexOf(q) !== -1 ||
          String(it.type || '').toLowerCase().indexOf(q) !== -1
        ) {
          visibleItems.push({ item: it, index: i });
        }
      }

      bodyHtml += '<div class="local-node-list" id="localNodeListScroll">';
      if (visibleItems.length === 0) {
        bodyHtml += '<div class="local-node-empty">没有匹配“' + escapeHtml(ed.search) + '”的节点</div>';
      } else {
        for (var k = 0; k < visibleItems.length; k++) {
          var item = visibleItems[k].item;
          var idxNum = visibleItems[k].index + 1;
          var isEditing = ed.editingId === item.id;
          var protoClass = 'proto-' + String(item.type || '').toLowerCase().replace(/[^a-z0-9_-]/g, '');

          bodyHtml +=
            '<div class="local-node-item' + (item.isNew ? ' is-new' : '') + (isEditing ? ' is-editing' : '') + '">' +
              '<div class="local-node-row">' +
                '<span class="local-node-index">#' + idxNum + '</span>' +
                '<div class="local-node-main">' +
                  '<div class="local-node-name-line">' +
                    '<span class="local-node-name">' +
                      '<span class="local-node-prefix' + (currentPrefix ? '' : ' hidden') + '">' + escapeHtml(currentPrefix) + '</span>' +
                      escapeHtml(item.name || '(未命名节点)') +
                    '</span>' +
                    (item.isNew ? '<span class="badge badge-ok">新增</span>' : '') +
                  '</div>' +
                  '<div class="node-meta">' +
                    '<span class="proto-badge ' + protoClass + '">' + escapeHtml(item.type || 'unknown') + '</span>' +
                    '<span class="mono">' + escapeHtml(item.server || '-') + (item.port ? ':' + escapeHtml(item.port) : '') + '</span>' +
                    (item.network ? '<span class="mini-tag">' + escapeHtml(item.network) + '</span>' : '') +
                    (item.tls ? '<span class="mini-tag">TLS</span>' : '') +
                    (item.udp ? '<span class="mini-tag">UDP</span>' : '') +
                  '</div>' +
                '</div>' +
                '<div class="local-node-actions">' +
                  '<button class="btn btn-sm" type="button" data-action="' + (isEditing ? 'local-cancel-edit' : 'local-edit-node') + '" data-node-id="' + escapeHtml(item.id) + '">' +
                    (isEditing ? '收起' : '编辑') +
                  '</button>' +
                  '<button class="btn btn-sm" type="button" data-action="local-copy-node" data-node-id="' + escapeHtml(item.id) + '">复制</button>' +
                  '<button class="btn btn-sm btn-danger-outline" type="button" data-action="local-delete-node" data-node-id="' + escapeHtml(item.id) + '">删除</button>' +
                '</div>' +
              '</div>' +
              (isEditing
                ? '<div class="local-node-edit-box">' +
                    '<div class="field">' +
                      '<label>节点名称</label>' +
                      '<input id="localNodeEditName" class="input" type="text" placeholder="输入新的节点名称" value="' + escapeHtml(ed.editName) + '" />' +
                      '<div class="field-hint">修改名称会自动回写至该节点配置中（保留原有协议与参数）。</div>' +
                    '</div>' +
                    '<div class="field">' +
                      '<label>原始节点链接 / 配置（可选修改）</label>' +
                      '<textarea id="localNodeEditRaw" class="textarea mono" style="min-height:76px;">' + escapeHtml(ed.editRaw) + '</textarea>' +
                    '</div>' +
                    (ed.editError ? '<div class="local-inline-err">' + escapeHtml(ed.editError) + '</div>' : '') +
                    '<div class="local-node-edit-actions">' +
                      '<button class="btn btn-sm" type="button" data-action="local-cancel-edit"' + (ed.savingEdit ? ' disabled' : '') + '>取消</button>' +
                      '<button class="btn btn-primary btn-sm" type="button" data-action="local-save-edit"' + (ed.savingEdit ? ' disabled' : '') + '>' +
                        (ed.savingEdit ? '应用中…' : '应用修改') +
                      '</button>' +
                    '</div>' +
                  '</div>'
                : '') +
            '</div>';
        }
      }
      bodyHtml += '</div>';
    }

    if (ed.invalidLines.length > 0) {
      bodyHtml +=
        '<div class="local-invalid-banner">' +
          '<span>检测到 ' + ed.invalidLines.length + ' 行未识别的原始内容，可在“源码模式”查看。</span>' +
          '<div style="display:flex;gap:6px;">' +
            '<button class="btn btn-sm" type="button" data-action="local-switch-mode" data-mode="raw">查看源码</button>' +
            '<button class="btn btn-sm btn-danger-outline" type="button" data-action="local-clear-invalid">清理未识别行</button>' +
          '</div>' +
        '</div>';
    }

    root.innerHTML = barHtml + bodyHtml;
  }

  function openSubModal(existingSub) {
    var isEdit = Boolean(existingSub);
    var source = existingSub && existingSub.source === 'local' ? 'local' : 'remote';
    var displayName = existingSub ? existingSub.displayName || existingSub.name : '';
    var nodePrefix = existingSub && typeof existingSub.nodePrefix === 'string' ? existingSub.nodePrefix : '';
    var excludeFilter = existingSub && typeof existingSub.excludeFilter === 'string' ? existingSub.excludeFilter : '';
    var initialLocalContent = existingSub ? existingSub.content || '' : '';

    initLocalEditor(initialLocalContent);

    openModal(
      '<div class="modal-header">' +
        '<h3>' + (isEdit ? '编辑订阅' : '添加订阅到储备池') + '</h3>' +
        '<button class="icon-btn" type="button" data-action="close-modal">✕</button>' +
      '</div>' +
      '<form id="subForm">' +
        '<input type="hidden" name="origName" value="' + escapeHtml(existingSub ? existingSub.name : '') + '" />' +
        '<input type="hidden" name="source" id="subSourceInput" value="' + escapeHtml(source) + '" />' +
        '<div class="segment">' +
          '<button class="segment-btn' + (source === 'remote' ? ' active' : '') + '" type="button" data-action="switch-sub-source" data-source="remote">远程订阅链接</button>' +
          '<button class="segment-btn' + (source === 'local' ? ' active' : '') + '" type="button" data-action="switch-sub-source" data-source="local">本地节点内容</button>' +
        '</div>' +
        '<div class="field">' +
          '<label>订阅名称</label>' +
          '<input class="input" id="subDisplayNameInput" name="displayName" required placeholder="例如：主力机场 / 日本自建" value="' + escapeHtml(displayName) + '" />' +
        '</div>' +
        '<div class="field">' +
          '<label>节点名称前缀（可选）</label>' +
          '<input class="input" id="subNodePrefixInput" name="nodePrefix" placeholder="例如：某某机场 | （留空保持原名，末尾空格会保留）" value="' + escapeHtml(nodePrefix) + '" />' +
          '<div class="client-chips" style="margin-top:6px;">' +
            '<button class="chip-btn" type="button" data-action="fill-node-prefix" data-template="pipe">用订阅名 + " | "</button>' +
            '<button class="chip-btn" type="button" data-action="fill-node-prefix" data-template="bracket">用 [订阅名] </button>' +
            '<button class="chip-btn" type="button" data-action="fill-node-prefix" data-template="clear">清空</button>' +
          '</div>' +
          '<div class="field-hint" id="subPrefixPreview">' + escapeHtml(formatPrefixPreviewText(nodePrefix)) + '</div>' +
        '</div>' +
        '<div class="field">' +
          '<label>拉取时排除节点（正则，可选）</label>' +
          '<input class="input mono" id="subExcludeFilterInput" name="excludeFilter" placeholder="例如：流量|套餐|官网|切换|重置（留空不过滤）" value="' + escapeHtml(excludeFilter) + '" />' +
          '<div class="client-chips" style="margin-top:6px;">' +
            '<button class="chip-btn" type="button" data-action="fill-sub-exclude" data-preset="common">填入常见杂项规则</button>' +
            '<button class="chip-btn" type="button" data-action="fill-sub-exclude" data-preset="clear">清空</button>' +
          '</div>' +
          '<div class="field-hint">按原始节点名过滤（不区分大小写），预览节点列表和所有出口链接都会自动剔除命中项。</div>' +
        '</div>' +
        '<div class="field' + (source === 'local' ? ' hidden' : '') + '" id="subRemoteField">' +
          '<label>订阅链接（支持多条，每行一个）</label>' +
          '<textarea class="textarea mono" name="url" placeholder="https://example.com/sub?token=...">' + escapeHtml(existingSub ? existingSub.url || '' : '') + '</textarea>' +
        '</div>' +
        '<div class="field' + (source === 'remote' ? ' hidden' : '') + '" id="subLocalField">' +
          '<div id="localNodeEditorRoot" class="local-editor"></div>' +
        '</div>' +
        '<details class="advanced-box">' +
          '<summary>高级选项（User-Agent / 拉取代理 / 内部标识）</summary>' +
          '<div class="field">' +
            '<label>User-Agent（部分机场会限制 UA）</label>' +
            '<input class="input mono" id="subUaInput" name="ua" placeholder="留空使用默认" value="' + escapeHtml(existingSub ? existingSub.ua || '' : '') + '" />' +
            '<div class="client-chips" style="margin-top:6px;">' +
              '<button class="chip-btn" type="button" data-action="fill-ua" data-ua="clash.meta">clash.meta</button>' +
              '<button class="chip-btn" type="button" data-action="fill-ua" data-ua="Shadowrocket/2100">Shadowrocket</button>' +
              '<button class="chip-btn" type="button" data-action="fill-ua" data-ua="sing-box">sing-box</button>' +
              '<button class="chip-btn" type="button" data-action="fill-ua" data-ua="">清空</button>' +
            '</div>' +
          '</div>' +
          '<div class="form-grid-2">' +
            '<div class="field">' +
              '<label>拉取代理（可选）</label>' +
              '<input class="input mono" name="proxy" placeholder="http://127.0.0.1:7890" value="' + escapeHtml(existingSub ? existingSub.proxy || '' : '') + '" />' +
            '</div>' +
            '<div class="field">' +
              '<label>自定义流量信息（可选）</label>' +
              '<input class="input mono" name="subUserinfo" placeholder="upload=...; download=...; total=..." value="' + escapeHtml(existingSub ? existingSub.subUserinfo || '' : '') + '" />' +
            '</div>' +
          '</div>' +
          '<div class="field" style="display:flex;align-items:center;gap:8px;">' +
            '<input type="checkbox" id="subPassUaChk" name="passThroughUA" style="width:16px;height:16px;"' + (existingSub && existingSub.passThroughUA ? ' checked' : '') + ' />' +
            '<label for="subPassUaChk" style="margin:0;font-weight:500;">透传客户端请求 User-Agent</label>' +
          '</div>' +
          (isEdit
            ? '<div class="field"><label>内部标识（不含 / 与 ::）</label><input class="input mono" name="slugName" value="' + escapeHtml(existingSub.name) + '" /></div>'
            : '') +
        '</details>' +
        '<div class="modal-footer">' +
          '<button class="btn" type="button" data-action="close-modal">取消</button>' +
          '<button class="btn btn-primary" type="submit">保存并拉取节点</button>' +
        '</div>' +
      '</form>',
      true,
    );

    renderLocalNodeEditor();
    if (initialLocalContent.trim()) {
      parseLocalContentIntoEditor(initialLocalContent, { isInitial: true });
    }
  }

  function openPreviewSubModal(subName) {
    var subObj = state.subs.find(function (s) {
      return s.name === subName;
    });
    var poolEntry = (state.nodePool.subscriptions || []).find(function (s) {
      return s.name === subName;
    });
    var title = (subObj && (subObj.displayName || subObj.name)) || subName;
    var nodes = poolEntry ? poolEntry.nodes || [] : [];

    var body = '';
    if (!poolEntry) {
      body = '<div class="loading-box">暂未拉取该订阅节点，点击下方刷新即可拉取。</div>';
    } else if (poolEntry.status === 'error') {
      body = '<div class="sub-error-banner">拉取失败：' + escapeHtml(poolEntry.error || '未知错误') + '</div>';
    } else if (nodes.length === 0) {
      body = '<div class="loading-box">该订阅下暂无节点</div>';
    } else {
      if (poolEntry.filteredOutCount > 0) {
        body +=
          '<div class="field-hint" style="margin-bottom:8px;">' +
            '已按本订阅规则自动过滤 <strong>' + poolEntry.filteredOutCount + '</strong> 个杂项节点（正则：<span class="mono">' + escapeHtml(poolEntry.excludeFilter || '') + '</span>）' +
          '</div>';
      }
      body += '<div class="sub-group" style="max-height:55vh;overflow-y:auto;"><div class="node-list">';
      for (var i = 0; i < nodes.length; i++) {
        var n = nodes[i];
        var protoClass = 'proto-' + String(n.type || '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
        body +=
          '<div class="node-row" style="cursor:default;">' +
            '<div class="node-main">' +
              '<div class="node-name">' + escapeHtml(n.name || '(未命名节点)') + '</div>' +
              '<div class="node-meta">' +
                '<span class="proto-badge ' + protoClass + '">' + escapeHtml(n.type || 'unknown') + '</span>' +
                '<span class="mono">' + escapeHtml(n.server || '-') + (n.port ? ':' + escapeHtml(n.port) : '') + '</span>' +
              '</div>' +
            '</div>' +
            '<div class="node-tags">' +
              (n.network ? '<span class="mini-tag">' + escapeHtml(n.network) + '</span>' : '') +
              (n.tls ? '<span class="mini-tag">TLS</span>' : '') +
            '</div>' +
          '</div>';
      }
      body += '</div></div>';
    }

    openModal(
      '<div class="modal-header">' +
        '<h3>节点预览 · ' + escapeHtml(title) + ' (' + nodes.length + ')</h3>' +
        '<button class="icon-btn" type="button" data-action="close-modal">✕</button>' +
      '</div>' +
      body +
      '<div class="modal-footer">' +
        (subObj && subObj.source === 'local'
          ? '<button class="btn" type="button" data-action="open-edit-sub-from-preview" data-sub-name="' + escapeHtml(subName) + '">编辑 / 新增节点</button>'
          : '') +
        '<button class="btn" type="button" data-action="refresh-preview-sub" data-sub-name="' + escapeHtml(subName) + '">↻ 重新拉取</button>' +
        '<button class="btn btn-primary" type="button" data-action="pick-sub-in-export" data-sub-name="' + escapeHtml(subName) + '">去统一出口勾选</button>' +
      '</div>',
      true,
    );
  }

  function openUserModal(existingUser) {
    var isEdit = Boolean(existingUser);
    openModal(
      '<div class="modal-header">' +
        '<h3>' + (isEdit ? '编辑用户 · ' + escapeHtml(existingUser.username) : '新建用户') + '</h3>' +
        '<button class="icon-btn" type="button" data-action="close-modal">✕</button>' +
      '</div>' +
      '<form id="adminUserForm">' +
        '<input type="hidden" name="userId" value="' + escapeHtml(existingUser ? existingUser.id : '') + '" />' +
        (!isEdit
          ? '<div class="field"><label>用户名（2-32 位字母/数字/._-）</label><input class="input mono" name="username" required pattern="[a-zA-Z0-9._-]{2,32}" /></div>'
          : '') +
        '<div class="field"><label>显示名称</label><input class="input" name="displayName" value="' + escapeHtml(existingUser ? existingUser.displayName || '' : '') + '" placeholder="可选" /></div>' +
        '<div class="field"><label>' + (isEdit ? '重置密码（留空不修改）' : '初始密码（至少 6 位）') + '</label><input class="input" type="password" name="password"' + (isEdit ? '' : ' required minlength="6"') + ' /></div>' +
        '<div class="modal-footer">' +
          '<button class="btn" type="button" data-action="close-modal">取消</button>' +
          '<button class="btn btn-primary" type="submit">' + (isEdit ? '保存更改' : '创建用户') + '</button>' +
        '</div>' +
      '</form>',
    );
  }

  /* -------------------- Actions -------------------- */

  async function quickCreateDefaultExport() {
    try {
      var created = await apiFetch('/auth/api/links', {
        method: 'POST',
        body: {
          name: '自用统一出口',
          sourceType: 'all',
          selectionMode: 'subs',
          selectedSubs: [],
          selectedNodes: [],
          excludedNodes: [],
        },
      });
      state.links.unshift(created);
      initDraftForLink(created);
      showToast('已创建统一出口，请在下方选择要跟随的订阅或节点并保存', 'ok');
      renderCurrentView();
    } catch (err) {
      showToast('创建失败：' + err.message, 'err');
    }
  }

  async function saveExportDraft() {
    var active = getActiveExportLink();
    if (!active || !state.draft || state.savingExport) return;
    state.savingExport = true;
    renderCurrentView();

    try {
      var updated = await apiFetch('/auth/api/links/' + encodeURIComponent(active.id), {
        method: 'PATCH',
        body: {
          selectionMode: state.draft.selectionMode,
          selectedSubs: Array.from(state.draft.selectedSubs),
          selectedNodes: Array.from(state.draft.selectedNodes),
          excludedNodes: Array.from(state.draft.excludedNodes),
        },
      });
      var idx = state.links.findIndex(function (l) {
        return l.id === updated.id;
      });
      if (idx >= 0) state.links[idx] = updated;
      initDraftForLink(updated);
      showToast('出口节点勾选已保存并立即生效', 'ok');
    } catch (err) {
      showToast('保存失败：' + err.message, 'err');
    } finally {
      state.savingExport = false;
      renderCurrentView();
    }
  }

  function convertSelectionMode(nextMode) {
    nextMode = normalizeClientSelectionMode(nextMode);
    if (!state.draft || state.draft.selectionMode === nextMode) return;

    var checkedKeySet = new Set();
    var subs = state.nodePool.subscriptions || [];
    for (var i = 0; i < subs.length; i++) {
      var nodes = subs[i].nodes || [];
      for (var j = 0; j < nodes.length; j++) {
        if (isNodeChecked(nodes[j].key)) {
          checkedKeySet.add(nodes[j].key);
        }
      }
    }

    if (nextMode === 'subs') {
      var nextSubs = new Set();
      var nextSel = new Set();
      for (var s = 0; s < subs.length; s++) {
        var sg = subs[s];
        var sgNodes = sg.nodes || [];
        var checkedInSg = [];
        for (var k = 0; k < sgNodes.length; k++) {
          if (checkedKeySet.has(sgNodes[k].key)) checkedInSg.push(sgNodes[k].key);
        }
        if (sgNodes.length > 0 && checkedInSg.length === sgNodes.length) {
          nextSubs.add(sg.name);
        } else {
          checkedInSg.forEach(function (key) {
            nextSel.add(key);
          });
        }
      }
      state.draft.selectedSubs = nextSubs;
      state.draft.selectedNodes = nextSel;
      state.draft.excludedNodes = new Set();
      state.draft.selectionMode = 'subs';
    } else if (nextMode === 'all') {
      var nextExcluded = new Set();
      for (var a = 0; a < subs.length; a++) {
        var aNodes = subs[a].nodes || [];
        for (var b = 0; b < aNodes.length; b++) {
          if (!checkedKeySet.has(aNodes[b].key)) {
            nextExcluded.add(aNodes[b].key);
          }
        }
      }
      state.draft.excludedNodes = nextExcluded;
      state.draft.selectionMode = 'all';
    } else {
      state.draft.selectedNodes = checkedKeySet;
      state.draft.selectionMode = 'selected';
    }
    renderCurrentView();
  }

  /* -------------------- Event Delegation -------------------- */

  document.addEventListener('click', async function (e) {
    var navBtn = e.target.closest('.nav-item[data-view]');
    if (navBtn) {
      switchView(navBtn.dataset.view);
      return;
    }

    var el = e.target.closest('[data-action]');
    if (!el) return;
    var action = el.dataset.action;

    if (action === 'close-modal') {
      closeModal();
      return;
    }

    if (action === 'copy-text') {
      copyText(el.dataset.copy || '', el.dataset.copyMsg || '链接已复制');
      return;
    }

    if (action === 'refresh-all-nodes') {
      loadNodePool({ refresh: true });
      return;
    }

    if (action === 'refresh-single-sub') {
      var subName = el.dataset.subName;
      if (subName) loadNodePool({ refresh: true, subName: subName });
      return;
    }

    if (action === 'goto-subs') {
      switchView('subs');
      return;
    }

    if (action === 'open-new-export') {
      openExportModal(null);
      return;
    }

    if (action === 'quick-create-export') {
      quickCreateDefaultExport();
      return;
    }

    if (action === 'select-export-tab') {
      var nextId = el.dataset.linkId;
      if (!nextId || nextId === state.activeExportId) return;
      if (isExportDirty() && !window.confirm('当前出口有未保存的节点勾选更改，切换后将丢弃未保存修改，确定继续吗？')) {
        return;
      }
      var target = state.links.find(function (l) {
        return l.id === nextId;
      });
      if (target) {
        initDraftForLink(target);
        renderCurrentView();
      }
      return;
    }

    if (action === 'edit-export-meta') {
      var linkToEdit = state.links.find(function (l) {
        return l.id === el.dataset.linkId;
      });
      if (linkToEdit) openExportModal(linkToEdit);
      return;
    }

    if (action === 'toggle-export-enabled') {
      var toggleTarget = state.links.find(function (l) {
        return l.id === el.dataset.linkId;
      });
      if (!toggleTarget) return;
      try {
        var updated = await apiFetch('/auth/api/links/' + encodeURIComponent(toggleTarget.id), {
          method: 'PATCH',
          body: { enabled: !toggleTarget.enabled },
        });
        var idx = state.links.findIndex(function (l) {
          return l.id === updated.id;
        });
        if (idx >= 0) state.links[idx] = updated;
        showToast(updated.enabled ? '出口已启用' : '出口已停用', 'ok');
        renderCurrentView();
      } catch (err) {
        showToast('操作失败：' + err.message, 'err');
      }
      return;
    }

    if (action === 'delete-export') {
      var delId = el.dataset.linkId;
      if (!delId || !window.confirm('确定删除该出口链接吗？删除后原订阅地址立即失效。')) return;
      try {
        await apiFetch('/auth/api/links/' + encodeURIComponent(delId), { method: 'DELETE' });
        state.links = state.links.filter(function (l) {
          return l.id !== delId;
        });
        var nextActive = getExportLinks()[0] || null;
        initDraftForLink(nextActive);
        showToast('出口链接已删除', 'ok');
        renderCurrentView();
      } catch (err) {
        showToast('删除失败：' + err.message, 'err');
      }
      return;
    }

    if (action === 'set-selection-mode') {
      convertSelectionMode(el.dataset.mode);
      return;
    }

    if (action === 'toggle-sub-follow') {
      var fSubName = el.dataset.subName;
      if (!fSubName || !state.draft) return;
      toggleSubFollow(fSubName, !state.draft.selectedSubs.has(fSubName));
      renderCurrentView();
      return;
    }

    if (action === 'follow-all-subs') {
      if (!state.draft) return;
      state.subs.forEach(function (s) {
        if (s && s.name) toggleSubFollow(s.name, true);
      });
      renderCurrentView();
      return;
    }

    if (action === 'unfollow-all-subs') {
      if (!state.draft) return;
      state.subs.forEach(function (s) {
        if (s && s.name) toggleSubFollow(s.name, false);
      });
      state.draft.selectedSubs.clear();
      renderCurrentView();
      return;
    }

    if (action === 'set-group-mode') {
      state.picker.groupMode = el.dataset.groupMode === 'flat' ? 'flat' : 'grouped';
      renderCurrentView();
      return;
    }

    if (action === 'set-sub-filter') {
      state.picker.subFilter = el.dataset.subName || '__all__';
      renderCurrentView();
      return;
    }

    if (action === 'reset-picker-filters') {
      state.picker.search = '';
      state.picker.subFilter = '__all__';
      state.picker.protoFilter = '__all__';
      state.picker.checkedFilter = 'all';
      renderCurrentView();
      return;
    }

    if (action === 'toggle-node') {
      var key = el.dataset.nodeKey;
      if (!key || !state.draft) return;
      setNodeChecked(key, !isNodeChecked(key));
      renderCurrentView();
      return;
    }

    if (action === 'toggle-sub-collapse') {
      var cSub = el.dataset.subName;
      if (!cSub) return;
      state.picker.collapsedSubs[cSub] = !state.picker.collapsedSubs[cSub];
      renderCurrentView();
      return;
    }

    if (action === 'toggle-collapse-all') {
      var poolSubs = state.nodePool.subscriptions || [];
      var allCollapsed = poolSubs.length > 0 && poolSubs.every(function (s) {
        return Boolean(state.picker.collapsedSubs[s.name]);
      });
      poolSubs.forEach(function (s) {
        state.picker.collapsedSubs[s.name] = !allCollapsed;
      });
      renderCurrentView();
      return;
    }

    if (action === 'batch-select') {
      var mode = el.dataset.mode;
      var ctx = getFilteredNodesContext();
      if (!state.draft) return;
      ctx.flat.forEach(function (n) {
        if (mode === 'all') setNodeChecked(n.key, true);
        else if (mode === 'none') setNodeChecked(n.key, false);
        else if (mode === 'invert') setNodeChecked(n.key, !isNodeChecked(n.key));
      });
      renderCurrentView();
      return;
    }

    if (action === 'discard-export-draft') {
      var active = getActiveExportLink();
      if (active) initDraftForLink(active);
      renderCurrentView();
      return;
    }

    if (action === 'save-export-draft') {
      saveExportDraft();
      return;
    }

    if (action === 'open-add-sub') {
      openSubModal(null);
      return;
    }

    if (action === 'open-edit-sub') {
      var editName = el.dataset.subName;
      var foundSub = state.subs.find(function (s) {
        return s.name === editName;
      });
      if (foundSub) openSubModal(foundSub);
      return;
    }

    if (action === 'switch-sub-source') {
      var src = el.dataset.source === 'local' ? 'local' : 'remote';
      var hidden = document.getElementById('subSourceInput');
      var remoteField = document.getElementById('subRemoteField');
      var localField = document.getElementById('subLocalField');
      if (hidden) hidden.value = src;
      if (remoteField) remoteField.classList.toggle('hidden', src !== 'remote');
      if (localField) localField.classList.toggle('hidden', src !== 'local');
      var segBtns = el.parentNode.querySelectorAll('.segment-btn');
      segBtns.forEach(function (btn) {
        btn.classList.toggle('active', btn.dataset.source === src);
      });
      if (src === 'local') {
        if (!state.localEditor) initLocalEditor('');
        renderLocalNodeEditor();
      }
      return;
    }

    if (action === 'local-switch-mode') {
      var edMode = state.localEditor;
      if (!edMode) return;
      var targetMode = el.dataset.mode === 'raw' ? 'raw' : 'visual';
      if (edMode.mode === targetMode) return;
      if (targetMode === 'raw') {
        edMode.rawDraft = getLocalEditorCurrentContent();
        edMode.editingId = null;
        edMode.editError = '';
        edMode.mode = 'raw';
        renderLocalNodeEditor();
      } else {
        var rawTa = document.getElementById('localNodeRawTextarea');
        var nextRawText = rawTa ? rawTa.value : edMode.rawDraft;
        edMode.rawDraft = nextRawText;
        if (nextRawText !== edMode.originalContent) {
          edMode.dirty = true;
        }
        edMode.mode = 'visual';
        parseLocalContentIntoEditor(nextRawText, { isInitial: false });
      }
      return;
    }

    if (action === 'local-toggle-adder') {
      var edAdder = state.localEditor;
      if (!edAdder) return;
      edAdder.showAdder = !edAdder.showAdder;
      edAdder.adderError = '';
      renderLocalNodeEditor();
      if (edAdder.showAdder) {
        var adderEl = document.getElementById('localNodeAdderInput');
        if (adderEl) adderEl.focus();
      }
      return;
    }

    if (action === 'local-add-nodes') {
      appendLocalNodesFromAdder();
      return;
    }

    if (action === 'local-edit-node') {
      startEditLocalNode(el.dataset.nodeId);
      return;
    }

    if (action === 'local-cancel-edit') {
      cancelEditLocalNode();
      return;
    }

    if (action === 'local-save-edit') {
      commitLocalNodeEdit();
      return;
    }

    if (action === 'local-copy-node') {
      var edCopy = state.localEditor;
      if (!edCopy) return;
      var copyTarget = edCopy.items.find(function (item) {
        return item.id === el.dataset.nodeId;
      });
      if (copyTarget && copyTarget.raw) {
        copyText(copyTarget.raw, '已复制节点链接');
      }
      return;
    }

    if (action === 'local-delete-node') {
      var edDel = state.localEditor;
      if (!edDel) return;
      var delNodeId = el.dataset.nodeId;
      var removedItem = edDel.items.find(function (item) {
        return item.id === delNodeId;
      });
      if (!removedItem) return;
      edDel.items = edDel.items.filter(function (item) {
        return item.id !== delNodeId;
      });
      if (edDel.editingId === delNodeId) {
        edDel.editingId = null;
        edDel.editError = '';
      }
      edDel.dirty = true;
      edDel.rawDraft = serializeLocalEditorContent(edDel);
      if (edDel.items.length === 0) {
        edDel.showAdder = true;
      }
      renderLocalNodeEditor();
      showToast('已移除节点“' + (removedItem.name || '未命名节点') + '”（保存后生效）', 'info');
      return;
    }

    if (action === 'local-clear-invalid') {
      var edClr = state.localEditor;
      if (!edClr) return;
      edClr.invalidLines = [];
      edClr.dirty = true;
      edClr.rawDraft = serializeLocalEditorContent(edClr);
      renderLocalNodeEditor();
      showToast('已清理未识别行（保存后生效）', 'info');
      return;
    }

    if (action === 'local-retry-parse') {
      var edRetry = state.localEditor;
      if (!edRetry) return;
      parseLocalContentIntoEditor(edRetry.rawDraft, { isInitial: false });
      return;
    }

    if (action === 'open-edit-sub-from-preview') {
      var previewEditName = el.dataset.subName;
      var previewSubObj = state.subs.find(function (s) {
        return s.name === previewEditName;
      });
      if (previewSubObj) openSubModal(previewSubObj);
      return;
    }

    if (action === 'fill-ua') {
      var uaInput = document.getElementById('subUaInput');
      if (uaInput) uaInput.value = el.dataset.ua || '';
      return;
    }

    if (action === 'fill-node-prefix') {
      var prefixInput = document.getElementById('subNodePrefixInput');
      var nameInput = document.getElementById('subDisplayNameInput');
      var tmpl = el.dataset.template;
      if (prefixInput) {
        var baseName = (nameInput && nameInput.value ? nameInput.value.trim() : '') || '订阅';
        if (tmpl === 'pipe') prefixInput.value = baseName + ' | ';
        else if (tmpl === 'bracket') prefixInput.value = '[' + baseName + '] ';
        else prefixInput.value = '';
        updateSubPrefixPreview();
      }
      return;
    }

    if (action === 'fill-sub-exclude') {
      var subExInput = document.getElementById('subExcludeFilterInput');
      if (subExInput) {
        subExInput.value = el.dataset.preset === 'common' ? COMMON_EXCLUDE_FILTER : '';
      }
      return;
    }

    if (action === 'fill-export-exclude') {
      var expExInput = document.getElementById('exportExcludeFilterInput');
      if (expExInput) {
        expExInput.value = el.dataset.preset === 'common' ? COMMON_EXCLUDE_FILTER : '';
      }
      return;
    }

    if (action === 'delete-sub') {
      var delSubName = el.dataset.subName;
      var subObj = state.subs.find(function (s) {
        return s.name === delSubName;
      });
      var label = (subObj && (subObj.displayName || subObj.name)) || delSubName;
      if (!window.confirm('确定从储备池删除订阅“' + label + '”吗？')) return;
      try {
        await apiFetch('/api/sub/' + encodeURIComponent(delSubName), { method: 'DELETE' });
        state.subs = state.subs.filter(function (s) {
          return s.name !== delSubName;
        });
        state.nodePool.subscriptions = (state.nodePool.subscriptions || []).filter(function (s) {
          return s.name !== delSubName;
        });
        state.nodePool.totalNodes = state.nodePool.subscriptions.reduce(function (sum, s) {
          return sum + (s.nodeCount || 0);
        }, 0);
        showToast('订阅已删除', 'ok');
        renderCurrentView();
      } catch (err) {
        showToast('删除失败：' + err.message, 'err');
      }
      return;
    }

    if (action === 'preview-sub-nodes') {
      openPreviewSubModal(el.dataset.subName);
      return;
    }

    if (action === 'refresh-preview-sub') {
      var pName = el.dataset.subName;
      await loadNodePool({ refresh: true, subName: pName });
      openPreviewSubModal(pName);
      return;
    }

    if (action === 'pick-sub-in-export') {
      closeModal();
      state.picker.subFilter = el.dataset.subName || '__all__';
      switchView('export');
      return;
    }

    if (action === 'rotate-subkey') {
      if (!window.confirm('重置专属订阅密钥后，原有的 /u/<密钥>/... 链接会全部失效，确定继续吗？')) return;
      try {
        var res = await apiFetch('/auth/api/me/sub-key/rotate', { method: 'POST' });
        if (res && res.user) state.user = res.user;
        showToast('专属订阅密钥已重置', 'ok');
        renderCurrentView();
      } catch (err) {
        showToast('操作失败：' + err.message, 'err');
      }
      return;
    }

    if (action === 'clear-tg-token') {
      if (!window.confirm('确定清除已保存的 Telegram Bot Token 吗？')) return;
      state.notifyBusy = true;
      renderCurrentView();
      try {
        state.notify = await apiFetch('/auth/api/notify', {
          method: 'PUT',
          body: { clearBotToken: true },
        });
        showToast('已清除 Bot Token', 'ok');
      } catch (err) {
        showToast('操作失败：' + err.message, 'err');
      } finally {
        state.notifyBusy = false;
        renderCurrentView();
      }
      return;
    }

    if (action === 'test-telegram-notify') {
      var tgForm = document.getElementById('telegramNotifyForm');
      var payload = {};
      if (tgForm) {
        var tfd = new FormData(tgForm);
        var tok = String(tfd.get('botToken') || '').trim();
        if (tok) payload.botToken = tok;
        payload.chatId = String(tfd.get('chatId') || '').trim();
        payload.apiBaseUrl = String(tfd.get('apiBaseUrl') || '').trim();
        payload.proxy = String(tfd.get('proxy') || '').trim();
      }
      state.notifyBusy = true;
      renderCurrentView();
      try {
        await apiFetch('/auth/api/notify/test', {
          method: 'POST',
          body: payload,
        });
        showToast('测试消息已发送，请查收 Telegram', 'ok');
      } catch (err) {
        showToast('发送失败：' + err.message, 'err');
      } finally {
        state.notifyBusy = false;
        renderCurrentView();
      }
      return;
    }

    if (action === 'run-notify-check') {
      state.notifyBusy = true;
      renderCurrentView();
      try {
        var chk = await apiFetch('/auth/api/notify/check', {
          method: 'POST',
          body: { force: false },
        });
        await loadNotifyConfig();
        if (chk.sendError) {
          showToast('巡检完成（触发 ' + chk.alertsFound + ' 项预警），但推送失败：' + chk.sendError, 'err');
        } else {
          showToast(
            '巡检完成：检查 ' + chk.checkedSubs + ' 条订阅，触发 ' + chk.alertsFound + ' 项预警，已推送 ' + chk.alertsSent + ' 项',
            'ok',
          );
        }
      } catch (err) {
        showToast('巡检失败：' + err.message, 'err');
      } finally {
        state.notifyBusy = false;
        renderCurrentView();
      }
      return;
    }

    if (action === 'reload-admin-users') {
      loadAdminUsers();
      return;
    }

    if (action === 'open-create-user') {
      openUserModal(null);
      return;
    }

    if (action === 'open-edit-user') {
      var uEdit = state.adminUsers.find(function (u) {
        return u.id === el.dataset.userId;
      });
      if (uEdit) openUserModal(uEdit);
      return;
    }

    if (action === 'admin-rotate-key') {
      if (!window.confirm('确定重置该用户的订阅密钥吗？')) return;
      try {
        await apiFetch('/auth/api/admin/users/' + encodeURIComponent(el.dataset.userId), {
          method: 'PATCH',
          body: { rotateSubKey: true },
        });
        showToast('密钥已重置', 'ok');
        loadAdminUsers();
      } catch (err) {
        showToast('操作失败：' + err.message, 'err');
      }
      return;
    }

    if (action === 'admin-toggle-disable') {
      var uTgt = state.adminUsers.find(function (u) {
        return u.id === el.dataset.userId;
      });
      if (!uTgt) return;
      try {
        await apiFetch('/auth/api/admin/users/' + encodeURIComponent(uTgt.id), {
          method: 'PATCH',
          body: { disabled: !uTgt.disabled },
        });
        showToast(uTgt.disabled ? '账号已启用' : '账号已禁用', 'ok');
        loadAdminUsers();
      } catch (err) {
        showToast('操作失败：' + err.message, 'err');
      }
      return;
    }

    if (action === 'admin-delete-user') {
      var uDel = state.adminUsers.find(function (u) {
        return u.id === el.dataset.userId;
      });
      if (!uDel) return;
      if (!window.confirm('确定删除用户 ' + uDel.username + ' 及其所有数据吗？该操作不可恢复。')) return;
      try {
        await apiFetch('/auth/api/admin/users/' + encodeURIComponent(uDel.id), { method: 'DELETE' });
        showToast('用户已删除', 'ok');
        loadAdminUsers();
      } catch (err) {
        showToast('删除失败：' + err.message, 'err');
      }
    }
  });

  document.addEventListener('change', function (e) {
    var target = e.target;
    if (target.id === 'pickerProtoSelect') {
      state.picker.protoFilter = target.value;
      renderCurrentView();
      return;
    }
    if (target.id === 'pickerCheckedSelect') {
      state.picker.checkedFilter = target.value;
      renderCurrentView();
      return;
    }
    if (target.dataset && target.dataset.action === 'toggle-sub-group') {
      var subName = target.dataset.subName;
      var checked = target.checked;
      var ctx = getFilteredNodesContext();
      var grp = ctx.groups.find(function (g) {
        return g.sub.name === subName;
      });
      if (grp) {
        grp.nodes.forEach(function (n) {
          setNodeChecked(n.key, checked);
        });
        renderCurrentView();
      }
    }
  });

  document.addEventListener('input', function (e) {
    var target = e.target;
    if (target.id === 'pickerSearchInput') {
      var pos = target.selectionStart;
      state.picker.search = target.value;
      renderCurrentView();
      var nextInput = document.getElementById('pickerSearchInput');
      if (nextInput) {
        nextInput.focus();
        if (typeof pos === 'number') nextInput.setSelectionRange(pos, pos);
      }
      return;
    }
    if (target.id === 'subNodePrefixInput') {
      updateSubPrefixPreview();
      return;
    }
    if (target.id === 'localNodeSearchInput' && state.localEditor) {
      var lPos = target.selectionStart;
      state.localEditor.search = target.value;
      renderLocalNodeEditor();
      var nextLocalSearch = document.getElementById('localNodeSearchInput');
      if (nextLocalSearch) {
        nextLocalSearch.focus();
        if (typeof lPos === 'number') nextLocalSearch.setSelectionRange(lPos, lPos);
      }
      return;
    }
    if (target.id === 'localNodeAdderInput' && state.localEditor) {
      state.localEditor.adderText = target.value;
      return;
    }
    if (target.id === 'localNodeEditName' && state.localEditor) {
      state.localEditor.editName = target.value;
      return;
    }
    if (target.id === 'localNodeEditRaw' && state.localEditor) {
      state.localEditor.editRaw = target.value;
      return;
    }
    if (target.id === 'localNodeRawTextarea' && state.localEditor) {
      state.localEditor.rawDraft = target.value;
      state.localEditor.dirty = true;
      return;
    }
    if (target.id === 'subsSearchInput') {
      var sPos = target.selectionStart;
      state.subsSearch = target.value;
      renderCurrentView();
      var nextSubInput = document.getElementById('subsSearchInput');
      if (nextSubInput) {
        nextSubInput.focus();
        if (typeof sPos === 'number') nextSubInput.setSelectionRange(sPos, sPos);
      }
    }
  });

  document.addEventListener('submit', async function (e) {
    var form = e.target;

    if (form.id === 'exportLinkForm') {
      e.preventDefault();
      var fd = new FormData(form);
      var linkId = String(fd.get('linkId') || '').trim();
      var expRaw = String(fd.get('expiresAt') || '').trim();
      var expiresAt = expRaw ? new Date(expRaw).getTime() : null;
      var payload = {
        name: String(fd.get('name') || '').trim(),
        target: String(fd.get('target') || '').trim(),
        excludeFilter: String(fd.get('excludeFilter') || '').trim(),
        expiresAt: expiresAt,
      };

      try {
        if (!linkId) {
          payload.sourceType = 'all';
          payload.selectionMode = normalizeClientSelectionMode(String(fd.get('selectionMode') || 'subs'));
          var created = await apiFetch('/auth/api/links', { method: 'POST', body: payload });
          state.links.unshift(created);
          initDraftForLink(created);
          closeModal();
          showToast('统一出口创建成功', 'ok');
          renderCurrentView();
        } else {
          if (fd.get('rotateToken')) payload.rotateToken = true;
          var updated = await apiFetch('/auth/api/links/' + encodeURIComponent(linkId), {
            method: 'PATCH',
            body: payload,
          });
          var idx = state.links.findIndex(function (l) {
            return l.id === updated.id;
          });
          if (idx >= 0) state.links[idx] = updated;
          closeModal();
          showToast('出口配置已更新', 'ok');
          renderCurrentView();
        }
      } catch (err) {
        showToast('保存失败：' + err.message, 'err');
      }
      return;
    }

    if (form.id === 'subForm') {
      e.preventDefault();
      var sfd = new FormData(form);
      var origName = String(sfd.get('origName') || '').trim();
      var source = String(sfd.get('source') || 'remote');
      var displayName = String(sfd.get('displayName') || '').trim();
      var nodePrefix = String(sfd.get('nodePrefix') || '');
      var excludeFilter = String(sfd.get('excludeFilter') || '').trim();
      var slugRaw = String(sfd.get('slugName') || '').trim();
      var url = String(sfd.get('url') || '').trim();
      var content = String(sfd.get('content') || '');
      var ua = String(sfd.get('ua') || '').trim();
      var proxy = String(sfd.get('proxy') || '').trim();
      var subUserinfo = String(sfd.get('subUserinfo') || '').trim();
      var passThroughUA = Boolean(sfd.get('passThroughUA'));

      if (source === 'local' && state.localEditor) {
        var edSubmit = state.localEditor;
        if (edSubmit.mode === 'visual') {
          if (edSubmit.loading || edSubmit.adding || edSubmit.savingEdit) {
            showToast('节点正在处理中，请稍候片刻再保存', 'info');
            return;
          }
          if (edSubmit.editingId) {
            var editApplied = await commitLocalNodeEdit();
            if (!editApplied) return;
          }
          var pendingAdderEl = document.getElementById('localNodeAdderInput');
          var pendingAdderText = pendingAdderEl ? pendingAdderEl.value : edSubmit.adderText;
          if (pendingAdderText && pendingAdderText.trim()) {
            edSubmit.adderText = pendingAdderText;
            var addRes = await appendLocalNodesFromAdder({ silentToast: true });
            if (!addRes.ok || addRes.hasInvalid) {
              showToast('新增节点框中有未能识别的内容，请检查后再保存', 'err');
              return;
            }
          }
        }
        content = getLocalEditorCurrentContent();
      }

      if (!displayName) {
        showToast('请输入订阅名称', 'err');
        return;
      }
      if (source === 'remote' && !url) {
        showToast('请输入远程订阅链接', 'err');
        return;
      }
      if (source === 'local' && !content.trim()) {
        showToast('请至少添加一个本地节点', 'err');
        return;
      }

      var finalSlug = origName ? slugRaw || origName : generateSubSlug(displayName);
      if (!finalSlug || finalSlug.indexOf('/') !== -1 || finalSlug.indexOf('::') !== -1) {
        showToast('内部标识不能为空，且不能包含 / 或 ::', 'err');
        return;
      }

      try {
        var prevSub = origName
          ? state.subs.find(function (s) {
              return s.name === origName;
            })
          : null;
        var subPayload = {
          name: finalSlug,
          displayName: displayName,
          nodePrefix: nodePrefix,
          excludeFilter: excludeFilter,
          source: source,
          url: source === 'remote' ? url : '',
          content: source === 'local' ? content : '',
          ua: ua,
          proxy: proxy,
          subUserinfo: subUserinfo,
          passThroughUA: passThroughUA,
          process: prevSub && Array.isArray(prevSub.process) ? prevSub.process : [],
        };

        var savedSub;
        if (origName) {
          savedSub = await apiFetch('/api/sub/' + encodeURIComponent(origName), {
            method: 'PATCH',
            body: subPayload,
          });
          // Reload links in case slug rename migrated node keys on server
          if (origName !== savedSub.name) {
            state.links = await apiFetch('/auth/api/links');
            var active = getActiveExportLink();
            if (active) initDraftForLink(active);
            state.nodePool.subscriptions = (state.nodePool.subscriptions || []).filter(function (s) {
              return s.name !== origName;
            });
            delete state.flows[origName];
          }
          var existingIdx = state.subs.findIndex(function (s) {
            return s.name === origName;
          });
          if (existingIdx >= 0) state.subs[existingIdx] = savedSub;
        } else {
          savedSub = await apiFetch('/api/subs', { method: 'POST', body: subPayload });
          state.subs.push(savedSub);
        }

        closeModal();
        showToast('订阅已保存，正在拉取节点…', 'info');
        renderCurrentView();

        var refreshed = await loadNodePool({ refresh: true, subName: savedSub.name });
        loadFlowForSub(savedSub);
        if (refreshed && refreshed.subscriptions && refreshed.subscriptions[0]) {
          var sRes = refreshed.subscriptions[0];
          if (sRes.status === 'ok') {
            showToast('订阅“' + displayName + '”解析完成，共 ' + sRes.nodeCount + ' 个节点', 'ok');
          }
        }
      } catch (err) {
        showToast('保存订阅失败：' + err.message, 'err');
      }
      return;
    }

    if (form.id === 'telegramNotifyForm') {
      e.preventDefault();
      var nfd = new FormData(form);
      var notifyPayload = {
        enabled: Boolean(nfd.get('enabled')),
        chatId: String(nfd.get('chatId') || '').trim(),
        trafficThresholdPct: Number(nfd.get('trafficThresholdPct') || 0),
        expireWarningDays: Number(nfd.get('expireWarningDays') || 0),
        checkIntervalMinutes: Number(nfd.get('checkIntervalMinutes') || 360),
        cooldownHours: Number(nfd.get('cooldownHours') || 24),
        alertOnFetchError: Boolean(nfd.get('alertOnFetchError')),
        apiBaseUrl: String(nfd.get('apiBaseUrl') || '').trim(),
        proxy: String(nfd.get('proxy') || '').trim(),
      };
      var rawToken = String(nfd.get('botToken') || '').trim();
      if (rawToken) {
        notifyPayload.botToken = rawToken;
      }
      state.notifyBusy = true;
      renderCurrentView();
      try {
        state.notify = await apiFetch('/auth/api/notify', {
          method: 'PUT',
          body: notifyPayload,
        });
        showToast('Telegram 预警配置已保存', 'ok');
      } catch (err) {
        showToast('保存失败：' + err.message, 'err');
      } finally {
        state.notifyBusy = false;
        renderCurrentView();
      }
      return;
    }

    if (form.id === 'passwordForm') {
      e.preventDefault();
      var pfd = new FormData(form);
      var currentPassword = String(pfd.get('currentPassword') || '');
      var newPassword = String(pfd.get('newPassword') || '');
      var confirmPassword = String(pfd.get('confirmPassword') || '');
      if (newPassword !== confirmPassword) {
        showToast('两次输入的新密码不一致', 'err');
        return;
      }
      try {
        await apiFetch('/auth/api/me/password', {
          method: 'POST',
          body: { currentPassword: currentPassword, newPassword: newPassword },
        });
        form.reset();
        showToast('密码已修改', 'ok');
      } catch (err) {
        showToast('修改失败：' + err.message, 'err');
      }
      return;
    }

    if (form.id === 'adminUserForm') {
      e.preventDefault();
      var ufd = new FormData(form);
      var userId = String(ufd.get('userId') || '').trim();
      var uDisplay = String(ufd.get('displayName') || '').trim();
      var uPass = String(ufd.get('password') || '');
      try {
        if (!userId) {
          await apiFetch('/auth/api/admin/users', {
            method: 'POST',
            body: {
              username: String(ufd.get('username') || '').trim(),
              displayName: uDisplay,
              password: uPass,
            },
          });
          showToast('用户创建成功', 'ok');
        } else {
          var patch = { displayName: uDisplay };
          if (uPass) patch.password = uPass;
          await apiFetch('/auth/api/admin/users/' + encodeURIComponent(userId), {
            method: 'PATCH',
            body: patch,
          });
          showToast('用户信息已更新', 'ok');
        }
        closeModal();
        loadAdminUsers();
      } catch (err) {
        showToast('保存失败：' + err.message, 'err');
      }
    }
  });

  dom.modalRoot.addEventListener('click', function (e) {
    if (e.target === dom.modalRoot) closeModal();
  });

  dom.mobileMenuBtn.addEventListener('click', openSidebarMobile);
  dom.sidebarCloseBtn.addEventListener('click', closeSidebarMobile);
  dom.sidebarBackdrop.addEventListener('click', closeSidebarMobile);

  dom.themeToggleBtn.addEventListener('click', function () {
    var order = ['auto', 'light', 'dark'];
    var next = order[(order.indexOf(state.theme) + 1) % order.length];
    applyTheme(next);
  });

  dom.logoutBtn.addEventListener('click', function () {
    if (isExportDirty() && !window.confirm('当前出口有未保存的勾选更改，确定退出登录吗？')) return;
    fetch('/auth/api/logout', { method: 'POST', credentials: 'same-origin' }).finally(function () {
      location.replace('/auth/login');
    });
  });

  window.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && e.target && e.target.id === 'localNodeEditName') {
      e.preventDefault();
      commitLocalNodeEdit();
      return;
    }
    if (e.key === 'Enter' && e.target && e.target.id === 'localNodeSearchInput') {
      e.preventDefault();
      return;
    }
    if (e.key === 'Escape' && !dom.modalRoot.classList.contains('hidden')) {
      if (state.localEditor && state.localEditor.editingId) {
        cancelEditLocalNode();
        return;
      }
      closeModal();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      if (state.view === 'export' && isExportDirty()) {
        e.preventDefault();
        saveExportDraft();
      }
    }
  });

  window.addEventListener('beforeunload', function (e) {
    if (isExportDirty()) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  /* -------------------- Bootstrap -------------------- */

  applyTheme(state.theme);
  updateShellChrome();

  loadCoreData()
    .then(function () {
      renderCurrentView();
      if (state.subs.length > 0) {
        loadNodePool({ refresh: false });
      }
    })
    .catch(function (err) {
      dom.mainContent.innerHTML =
        '<div class="card" style="color:var(--danger);">初始化失败：' + escapeHtml(err.message || err) + '</div>';
    });
})();
