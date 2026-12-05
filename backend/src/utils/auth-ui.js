function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function safeJsonForScript(data) {
    return JSON.stringify(data)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

const BASE_STYLES = `
:root {
    --bg: #f4f6fb;
    --card: #ffffff;
    --card-border: #e4e8f0;
    --text: #18212f;
    --muted: #5d6b82;
    --primary: #2563eb;
    --primary-hover: #1d4ed8;
    --danger: #dc2626;
    --danger-hover: #b91c1c;
    --success: #16a34a;
    --warn: #d97706;
    --input-bg: #f9fafc;
    --shadow: 0 10px 30px rgba(15, 23, 42, 0.06);
}
@media (prefers-color-scheme: dark) {
    :root {
        --bg: #0f172a;
        --card: #1e293b;
        --card-border: #334155;
        --text: #f1f5f9;
        --muted: #94a3b8;
        --primary: #3b82f6;
        --primary-hover: #2563eb;
        --danger: #ef4444;
        --danger-hover: #dc2626;
        --success: #22c55e;
        --warn: #f59e0b;
        --input-bg: #0f172a;
        --shadow: 0 10px 30px rgba(0, 0, 0, 0.35);
    }
}
* { box-sizing: border-box; }
body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
    background: var(--bg);
    color: var(--text);
    line-height: 1.5;
}
a { color: var(--primary); text-decoration: none; }
a:hover { text-decoration: underline; }
.auth-center {
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px 16px;
}
.auth-card {
    width: 100%;
    max-width: 420px;
    background: var(--card);
    border: 1px solid var(--card-border);
    border-radius: 16px;
    padding: 28px;
    box-shadow: var(--shadow);
}
.brand {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 18px;
}
.brand-badge {
    width: 36px;
    height: 36px;
    border-radius: 10px;
    background: linear-gradient(135deg, #2563eb, #06b6d4);
    color: #fff;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-weight: 700;
    font-size: 16px;
}
.brand h1 {
    margin: 0;
    font-size: 20px;
    font-weight: 700;
}
.subtitle {
    margin: 0 0 20px;
    font-size: 14px;
    color: var(--muted);
}
.field {
    margin-bottom: 14px;
}
.field label {
    display: block;
    font-size: 13px;
    font-weight: 600;
    margin-bottom: 6px;
}
.field input, .field select {
    width: 100%;
    padding: 10px 12px;
    border-radius: 10px;
    border: 1px solid var(--card-border);
    background: var(--input-bg);
    color: var(--text);
    font-size: 14px;
    outline: none;
}
.field input:focus, .field select:focus {
    border-color: var(--primary);
}
.btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 9px 14px;
    border-radius: 10px;
    border: 1px solid transparent;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.15s, border-color 0.15s, opacity 0.15s;
}
.btn:disabled { opacity: 0.6; cursor: not-allowed; }
.btn-primary { background: var(--primary); color: #fff; }
.btn-primary:hover:not(:disabled) { background: var(--primary-hover); }
.btn-secondary {
    background: transparent;
    color: var(--text);
    border-color: var(--card-border);
}
.btn-secondary:hover:not(:disabled) { background: rgba(148, 163, 184, 0.12); }
.btn-danger { background: var(--danger); color: #fff; }
.btn-danger:hover:not(:disabled) { background: var(--danger-hover); }
.btn-sm { padding: 5px 10px; font-size: 12px; border-radius: 8px; }
.btn-block { width: 100%; padding: 11px 16px; }
.alert {
    padding: 10px 12px;
    border-radius: 10px;
    font-size: 13px;
    margin-bottom: 14px;
    display: none;
}
.alert.show { display: block; }
.alert-error { background: rgba(220, 38, 38, 0.12); color: var(--danger); border: 1px solid rgba(220, 38, 38, 0.28); }
.alert-success { background: rgba(22, 163, 74, 0.12); color: var(--success); border: 1px solid rgba(22, 163, 74, 0.28); }
.page-wrap {
    max-width: 1080px;
    margin: 0 auto;
    padding: 20px 16px 48px;
}
.topbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    background: var(--card);
    border: 1px solid var(--card-border);
    border-radius: 14px;
    padding: 12px 18px;
    margin-bottom: 20px;
    box-shadow: var(--shadow);
}
.topbar-nav {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
}
.card {
    background: var(--card);
    border: 1px solid var(--card-border);
    border-radius: 14px;
    padding: 20px;
    margin-bottom: 20px;
    box-shadow: var(--shadow);
}
.card h2 {
    margin: 0 0 6px;
    font-size: 17px;
}
.card-desc {
    margin: 0 0 16px;
    font-size: 13px;
    color: var(--muted);
}
.grid-2 {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 12px;
}
.grid-3 {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 12px;
}
.table-wrap { overflow-x: auto; }
table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
}
th, td {
    text-align: left;
    padding: 10px 8px;
    border-bottom: 1px solid var(--card-border);
    vertical-align: middle;
}
th { color: var(--muted); font-weight: 600; white-space: nowrap; }
.badge {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
}
.badge-admin { background: rgba(37, 99, 235, 0.14); color: var(--primary); }
.badge-user { background: rgba(100, 116, 139, 0.14); color: var(--muted); }
.badge-ok { background: rgba(22, 163, 74, 0.14); color: var(--success); }
.badge-off { background: rgba(220, 38, 38, 0.14); color: var(--danger); }
.mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    word-break: break-all;
}
.actions {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
}
.code-box {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px 12px;
    border-radius: 10px;
    background: var(--input-bg);
    border: 1px solid var(--card-border);
}
`;

function renderShell(title, bodyHtml, scriptJs = '') {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} - Sub-Store</title>
<style>${BASE_STYLES}</style>
</head>
<body>
${bodyHtml}
${scriptJs ? `<script>${scriptJs}</script>` : ''}
</body>
</html>`;
}

export function renderSetupPage() {
    const body = `
<div class="auth-center">
  <div class="auth-card">
    <div class="brand">
      <div class="brand-badge">S</div>
      <h1>初始化管理员账号</h1>
    </div>
    <p class="subtitle">首次访问 Sub-Store，请创建唯一的系统管理员账号。创建后可在后台添加和管理其他用户。</p>
    <div id="alert" class="alert"></div>
    <form id="setupForm">
      <div class="field">
        <label for="username">管理员用户名</label>
        <input id="username" name="username" type="text" required minlength="2" maxlength="32" pattern="[a-zA-Z0-9._-]{2,32}" placeholder="例如 admin (2-32位字母数字)" autocomplete="username">
      </div>
      <div class="field">
        <label for="displayName">显示名称（可选）</label>
        <input id="displayName" name="displayName" type="text" maxlength="40" placeholder="例如 管理员">
      </div>
      <div class="field">
        <label for="password">登录密码</label>
        <input id="password" name="password" type="password" required minlength="6" maxlength="128" placeholder="至少 6 位" autocomplete="new-password">
      </div>
      <div class="field">
        <label for="confirmPassword">确认密码</label>
        <input id="confirmPassword" name="confirmPassword" type="password" required minlength="6" maxlength="128" placeholder="再次输入密码" autocomplete="new-password">
      </div>
      <button id="submitBtn" class="btn btn-primary btn-block" type="submit">创建管理员并进入面板</button>
    </form>
  </div>
</div>`;

    const script = `
const form = document.getElementById('setupForm');
const alertBox = document.getElementById('alert');
const submitBtn = document.getElementById('submitBtn');
function showAlert(msg, type) {
    alertBox.textContent = msg;
    alertBox.className = 'alert show ' + (type === 'success' ? 'alert-success' : 'alert-error');
}
form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = document.getElementById('username').value.trim();
    const displayName = document.getElementById('displayName').value.trim();
    const password = document.getElementById('password').value;
    const confirmPassword = document.getElementById('confirmPassword').value;
    if (password !== confirmPassword) {
        showAlert('两次输入的密码不一致', 'error');
        return;
    }
    submitBtn.disabled = true;
    try {
        const res = await fetch('/auth/api/setup', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ username, displayName, password }),
        });
        const json = await res.json();
        if (!res.ok || json.status !== 'success') {
            showAlert(json.error?.message || json.message || '初始化失败', 'error');
            submitBtn.disabled = false;
            return;
        }
        const user = json.data.user;
        localStorage.clear();
        localStorage.setItem('__ss_auth_uid', user.id);
        localStorage.setItem('__ss_auth_subkey', user.subKey);
        location.replace('/?api=' + encodeURIComponent(location.origin + '/u/' + user.subKey));
    } catch (err) {
        showAlert('请求失败：' + err.message, 'error');
        submitBtn.disabled = false;
    }
});`;

    return renderShell('初始化管理员', body, script);
}

export function renderLoginPage(redirectPath = '/') {
    const safeRedirect =
        typeof redirectPath === 'string' &&
        redirectPath.startsWith('/') &&
        !redirectPath.startsWith('//') &&
        !redirectPath.startsWith('/auth/login') &&
        !redirectPath.startsWith('/auth/setup')
            ? redirectPath
            : '/';

    const body = `
<div class="auth-center">
  <div class="auth-card">
    <div class="brand">
      <div class="brand-badge">S</div>
      <h1>登录 Sub-Store</h1>
    </div>
    <p class="subtitle">请输入账号与密码以管理你的订阅配置与统一订阅链接。</p>
    <div id="alert" class="alert"></div>
    <form id="loginForm">
      <div class="field">
        <label for="username">用户名</label>
        <input id="username" name="username" type="text" required placeholder="输入用户名" autocomplete="username">
      </div>
      <div class="field">
        <label for="password">密码</label>
        <input id="password" name="password" type="password" required placeholder="输入密码" autocomplete="current-password">
      </div>
      <button id="submitBtn" class="btn btn-primary btn-block" type="submit">登录</button>
    </form>
  </div>
</div>`;

    const script = `
const redirectTarget = ${safeJsonForScript(safeRedirect)};
const form = document.getElementById('loginForm');
const alertBox = document.getElementById('alert');
const submitBtn = document.getElementById('submitBtn');
function showAlert(msg, type) {
    alertBox.textContent = msg;
    alertBox.className = 'alert show ' + (type === 'success' ? 'alert-success' : 'alert-error');
}
form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = document.getElementById('username').value.trim();
    const password = document.getElementById('password').value;
    submitBtn.disabled = true;
    try {
        const res = await fetch('/auth/api/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ username, password }),
        });
        const json = await res.json();
        if (!res.ok || json.status !== 'success') {
            showAlert(json.error?.message || json.message || '登录失败', 'error');
            submitBtn.disabled = false;
            return;
        }
        const user = json.data.user;
        const prevUid = localStorage.getItem('__ss_auth_uid');
        const prevSubKey = localStorage.getItem('__ss_auth_subkey');
        if (prevUid !== user.id || prevSubKey !== user.subKey) {
            localStorage.clear();
            localStorage.setItem('__ss_auth_uid', user.id);
            localStorage.setItem('__ss_auth_subkey', user.subKey);
            location.replace('/?api=' + encodeURIComponent(location.origin + '/u/' + user.subKey));
            return;
        }
        location.replace(redirectTarget || '/');
    } catch (err) {
        showAlert('请求失败：' + err.message, 'error');
        submitBtn.disabled = false;
    }
});`;

    return renderShell('登录', body, script);
}

function renderTopbar(user, activeTab) {
    return `
<div class="topbar">
  <div class="brand" style="margin-bottom:0">
    <div class="brand-badge">S</div>
    <div>
      <div style="font-weight:700;font-size:16px">Sub-Store 多用户控制台</div>
      <div style="font-size:12px;color:var(--muted)">
        当前用户：<strong>${escapeHtml(user.displayName || user.username)}</strong> (@${escapeHtml(user.username)})
        <span class="badge ${user.role === 'admin' ? 'badge-admin' : 'badge-user'}">${user.role === 'admin' ? '管理员' : '普通用户'}</span>
      </div>
    </div>
  </div>
  <div class="topbar-nav">
    <a class="btn btn-secondary btn-sm" href="/">返回订阅面板</a>
    <a class="btn ${activeTab === 'account' ? 'btn-primary' : 'btn-secondary'} btn-sm" href="/auth/account">统一订阅 &amp; 账号</a>
    ${user.role === 'admin' ? `<a class="btn ${activeTab === 'admin' ? 'btn-primary' : 'btn-secondary'} btn-sm" href="/auth/admin">用户管理</a>` : ''}
    <button id="logoutBtn" class="btn btn-secondary btn-sm" type="button">退出登录</button>
  </div>
</div>`;
}

export function renderAccountPage(user) {
    const body = `
<div class="page-wrap">
  ${renderTopbar(user, 'account')}
  <div id="globalAlert" class="alert"></div>

  <div class="card">
    <h2>创建统一订阅链接</h2>
    <p class="card-desc">生成专属 <span class="mono">/s/令牌</span> 链接直接导入 Clash / sing-box / Surge / Loon / Shadowrocket / Quantumult X 等客户端。可一键聚合名下所有订阅，或绑定单个订阅/组合/文件。</p>
    <form id="createLinkForm">
      <div class="grid-3">
        <div class="field">
          <label for="linkName">备注名称</label>
          <input id="linkName" type="text" placeholder="例如 主力全部节点" maxlength="64">
        </div>
        <div class="field">
          <label for="sourceType">订阅来源</label>
          <select id="sourceType">
            <option value="all">全部订阅聚合 (All Subs)</option>
            <option value="sub">单条订阅 (Subscription)</option>
            <option value="col">组合订阅 (Collection)</option>
            <option value="file">托管文件 (File)</option>
          </select>
        </div>
        <div class="field" id="sourceNameWrap" style="display:none">
          <label for="sourceName">选择具体项目</label>
          <select id="sourceName"></select>
        </div>
        <div class="field">
          <label for="targetPlatform">输出格式</label>
          <select id="targetPlatform">
            <option value="">自动识别客户端 (按 User-Agent)</option>
            <option value="ClashMeta">Clash.Meta / mihomo</option>
            <option value="sing-box">sing-box</option>
            <option value="Surge">Surge</option>
            <option value="SurgeMac">SurgeMac</option>
            <option value="Loon">Loon</option>
            <option value="Stash">Stash</option>
            <option value="QX">Quantumult X</option>
            <option value="Shadowrocket">Shadowrocket</option>
            <option value="Egern">Egern</option>
            <option value="Surfboard">Surfboard</option>
            <option value="V2Ray">V2Ray (Base64)</option>
            <option value="URI">URI (明文节点列表)</option>
            <option value="JSON">JSON</option>
          </select>
        </div>
        <div class="field">
          <label for="expiresPreset">有效期</label>
          <select id="expiresPreset">
            <option value="">永久有效</option>
            <option value="7">7 天</option>
            <option value="30">30 天</option>
            <option value="90">90 天</option>
            <option value="365">365 天</option>
          </select>
        </div>
        <div class="field">
          <label for="linkQuery">附加查询参数（可选）</label>
          <input id="linkQuery" type="text" placeholder="例如 noFlow=true">
        </div>
      </div>
      <button class="btn btn-primary" type="submit">生成统一订阅链接</button>
    </form>
  </div>

  <div class="card">
    <h2>我的统一订阅链接</h2>
    <p class="card-desc">链接支持在末尾追加 <span class="mono">/目标平台</span> 动态覆盖输出格式，例如 <span class="mono">/s/xxx/sing-box</span>。</p>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>名称</th>
            <th>来源</th>
            <th>默认格式</th>
            <th>订阅地址</th>
            <th>状态 / 访问</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody id="linksTbody">
          <tr><td colspan="6" style="color:var(--muted)">加载中...</td></tr>
        </tbody>
      </table>
    </div>
  </div>

  <div class="grid-2">
    <div class="card">
      <h2>个人订阅密钥前缀 (SubKey)</h2>
      <p class="card-desc">面板已自动绑定该用户专属 API 地址；你也可以用它拼接原版 <span class="mono">/download/名称</span> 个人拉取链接（仅限订阅拉取，管理接口仍需登录态）。</p>
      <div class="code-box" style="margin-bottom:12px">
        <span id="subKeyUrl" class="mono"></span>
        <div class="actions">
          <button id="copySubKeyBtn" class="btn btn-secondary btn-sm" type="button">复制地址</button>
          <button id="rotateSubKeyBtn" class="btn btn-danger btn-sm" type="button">重置密钥</button>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>修改登录密码</h2>
      <p class="card-desc">修改密码后，旧设备上的登录会话将自动失效。</p>
      <form id="passwordForm">
        <div class="field">
          <label for="currentPassword">当前密码</label>
          <input id="currentPassword" type="password" required autocomplete="current-password">
        </div>
        <div class="field">
          <label for="newPassword">新密码（至少 6 位）</label>
          <input id="newPassword" type="password" required minlength="6" maxlength="128" autocomplete="new-password">
        </div>
        <button class="btn btn-primary" type="submit">更新密码</button>
      </form>
    </div>
  </div>
</div>`;

    const script = `
let currentUser = ${safeJsonForScript(user)};
let userSources = { subs: [], collections: [], files: [] };
let links = [];

const alertBox = document.getElementById('globalAlert');
function showAlert(msg, type) {
    alertBox.textContent = msg;
    alertBox.className = 'alert show ' + (type === 'success' ? 'alert-success' : 'alert-error');
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function apiFetch(url, options = {}) {
    const res = await fetch(url, {
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
        ...options,
    });
    if (res.status === 401) {
        location.replace('/auth/login?redirect=' + encodeURIComponent(location.pathname));
        throw new Error('未登录');
    }
    const json = await res.json();
    if (!res.ok || json.status !== 'success') {
        throw new Error(json.error?.message || json.message || '请求失败');
    }
    return json.data;
}

function updateSubKeyUI() {
    document.getElementById('subKeyUrl').textContent = location.origin + '/u/' + currentUser.subKey;
}

function renderSourceSelect() {
    const type = document.getElementById('sourceType').value;
    const wrap = document.getElementById('sourceNameWrap');
    const select = document.getElementById('sourceName');
    if (type === 'all') {
        wrap.style.display = 'none';
        select.innerHTML = '';
        return;
    }
    wrap.style.display = 'block';
    const list = type === 'sub' ? userSources.subs : (type === 'col' ? userSources.collections : userSources.files);
    if (!list.length) {
        select.innerHTML = '<option value="">（当前名下暂无可用项，请先到面板创建）</option>';
        return;
    }
    select.innerHTML = list.map((item) => {
        const label = item.displayName ? item.displayName + ' (' + item.name + ')' : item.name;
        return '<option value="' + escapeHtmlClient(item.name) + '">' + escapeHtmlClient(label) + '</option>';
    }).join('');
}

function escapeHtmlClient(str) {
    return String(str ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function formatSourceLabel(link) {
    if (link.sourceType === 'all') return '全部订阅聚合';
    const map = { sub: '单条订阅', col: '组合订阅', file: '托管文件' };
    return (map[link.sourceType] || link.sourceType) + ': ' + link.sourceName;
}

function renderLinks() {
    const tbody = document.getElementById('linksTbody');
    if (!links.length) {
        tbody.innerHTML = '<tr><td colspan="6" style="color:var(--muted)">暂未创建统一订阅链接</td></tr>';
        return;
    }
    tbody.innerHTML = links.map((link) => {
        const url = location.origin + '/s/' + link.token;
        const expired = link.expiresAt && Date.now() > link.expiresAt;
        const statusBadge = !link.enabled
            ? '<span class="badge badge-off">已停用</span>'
            : (expired ? '<span class="badge badge-off">已过期</span>' : '<span class="badge badge-ok">启用中</span>');
        const expText = link.expiresAt ? ('到期: ' + new Date(link.expiresAt).toLocaleDateString()) : '永久';
        return '<tr>' +
            '<td><strong>' + escapeHtmlClient(link.name) + '</strong></td>' +
            '<td>' + escapeHtmlClient(formatSourceLabel(link)) + '</td>' +
            '<td>' + escapeHtmlClient(link.target || '自动识别') + '</td>' +
            '<td><div class="mono" style="max-width:260px">' + escapeHtmlClient(url) + '</div></td>' +
            '<td>' + statusBadge + '<div style="font-size:11px;color:var(--muted);margin-top:4px">访问 ' + (link.accessCount || 0) + ' 次 · ' + escapeHtmlClient(expText) + '</div></td>' +
            '<td><div class="actions">' +
              '<button class="btn btn-secondary btn-sm" type="button" data-action="copy" data-url="' + escapeHtmlClient(url) + '">复制</button>' +
              '<button class="btn btn-secondary btn-sm" type="button" data-action="toggle" data-id="' + escapeHtmlClient(link.id) + '" data-enabled="' + (!link.enabled) + '">' + (link.enabled ? '停用' : '启用') + '</button>' +
              '<button class="btn btn-secondary btn-sm" type="button" data-action="rotate" data-id="' + escapeHtmlClient(link.id) + '">换链</button>' +
              '<button class="btn btn-danger btn-sm" type="button" data-action="delete" data-id="' + escapeHtmlClient(link.id) + '">删除</button>' +
            '</div></td>' +
          '</tr>';
    }).join('');
}

async function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
    } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
    }
    showAlert('已复制到剪贴板：' + text, 'success');
}

async function loadData() {
    try {
        const [me, linkList] = await Promise.all([
            apiFetch('/auth/api/me'),
            apiFetch('/auth/api/links'),
        ]);
        currentUser = me.user;
        userSources = me.sources || { subs: [], collections: [], files: [] };
        links = linkList || [];
        updateSubKeyUI();
        renderSourceSelect();
        renderLinks();
    } catch (err) {
        showAlert(err.message, 'error');
    }
}

document.getElementById('sourceType').addEventListener('change', renderSourceSelect);

document.getElementById('createLinkForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const sourceType = document.getElementById('sourceType').value;
    const sourceName = document.getElementById('sourceName').value;
    if (sourceType !== 'all' && !sourceName) {
        showAlert('请先在面板创建对应的订阅、组合或文件后再选择', 'error');
        return;
    }
    const days = Number(document.getElementById('expiresPreset').value || 0);
    const expiresAt = days > 0 ? Date.now() + days * 86400000 : null;
    try {
        await apiFetch('/auth/api/links', {
            method: 'POST',
            body: JSON.stringify({
                name: document.getElementById('linkName').value.trim(),
                sourceType,
                sourceName,
                target: document.getElementById('targetPlatform').value,
                query: document.getElementById('linkQuery').value.trim(),
                expiresAt,
            }),
        });
        document.getElementById('linkName').value = '';
        document.getElementById('linkQuery').value = '';
        showAlert('统一订阅链接已生成', 'success');
        await loadData();
    } catch (err) {
        showAlert(err.message, 'error');
    }
});

document.getElementById('linksTbody').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const id = btn.dataset.id;
    try {
        if (action === 'copy') {
            await copyText(btn.dataset.url);
        } else if (action === 'toggle') {
            await apiFetch('/auth/api/links/' + encodeURIComponent(id), {
                method: 'PATCH',
                body: JSON.stringify({ enabled: btn.dataset.enabled === 'true' }),
            });
            await loadData();
        } else if (action === 'rotate') {
            if (!confirm('重置后原 /s/ 链接将立即失效，确定更换？')) return;
            await apiFetch('/auth/api/links/' + encodeURIComponent(id), {
                method: 'PATCH',
                body: JSON.stringify({ rotateToken: true }),
            });
            showAlert('链接令牌已更换', 'success');
            await loadData();
        } else if (action === 'delete') {
            if (!confirm('确定删除该统一订阅链接？')) return;
            await apiFetch('/auth/api/links/' + encodeURIComponent(id), { method: 'DELETE' });
            showAlert('已删除链接', 'success');
            await loadData();
        }
    } catch (err) {
        showAlert(err.message, 'error');
    }
});

document.getElementById('copySubKeyBtn').addEventListener('click', () => {
    copyText(location.origin + '/u/' + currentUser.subKey);
});

document.getElementById('rotateSubKeyBtn').addEventListener('click', async () => {
    if (!confirm('重置个人订阅密钥后，之前使用 /u/旧密钥/download/... 的链接将全部失效，并会刷新面板 API 绑定。确定继续？')) return;
    try {
        const data = await apiFetch('/auth/api/me/sub-key/rotate', { method: 'POST', body: '{}' });
        currentUser = data.user;
        localStorage.setItem('__ss_auth_subkey', currentUser.subKey);
        updateSubKeyUI();
        showAlert('个人订阅密钥已重置', 'success');
    } catch (err) {
        showAlert(err.message, 'error');
    }
});

document.getElementById('passwordForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
        await apiFetch('/auth/api/me/password', {
            method: 'POST',
            body: JSON.stringify({
                currentPassword: document.getElementById('currentPassword').value,
                newPassword: document.getElementById('newPassword').value,
            }),
        });
        document.getElementById('passwordForm').reset();
        showAlert('密码已更新', 'success');
    } catch (err) {
        showAlert(err.message, 'error');
    }
});

document.getElementById('logoutBtn').addEventListener('click', async () => {
    await fetch('/auth/api/logout', { method: 'POST', credentials: 'same-origin' });
    location.replace('/auth/login');
});

loadData();`;

    return renderShell('统一订阅与账号设置', body, script);
}

export function renderAdminPage(user) {
    const body = `
<div class="page-wrap">
  ${renderTopbar(user, 'admin')}
  <div id="globalAlert" class="alert"></div>

  <div class="card">
    <h2>创建新用户</h2>
    <p class="card-desc">每个普通用户拥有完全独立的订阅、组合、文件、设置、分享令牌与统一订阅链接，互不可见。</p>
    <form id="createUserForm">
      <div class="grid-3">
        <div class="field">
          <label for="newUsername">用户名</label>
          <input id="newUsername" type="text" required minlength="2" maxlength="32" pattern="[a-zA-Z0-9._-]{2,32}" placeholder="2-32位字母数字">
        </div>
        <div class="field">
          <label for="newDisplayName">显示名称（可选）</label>
          <input id="newDisplayName" type="text" maxlength="40" placeholder="例如 张三">
        </div>
        <div class="field">
          <label for="newUserPassword">初始密码</label>
          <input id="newUserPassword" type="password" required minlength="6" maxlength="128" placeholder="至少 6 位">
        </div>
      </div>
      <button class="btn btn-primary" type="submit">创建用户</button>
    </form>
  </div>

  <div class="card">
    <h2>用户列表</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>用户名</th>
            <th>角色</th>
            <th>状态</th>
            <th>数据统计 (订阅/组合/文件/链接)</th>
            <th>最近登录</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody id="usersTbody">
          <tr><td colspan="6" style="color:var(--muted)">加载中...</td></tr>
        </tbody>
      </table>
    </div>
  </div>
</div>`;

    const script = `
const alertBox = document.getElementById('globalAlert');
function showAlert(msg, type) {
    alertBox.textContent = msg;
    alertBox.className = 'alert show ' + (type === 'success' ? 'alert-success' : 'alert-error');
}
function escapeHtmlClient(str) {
    return String(str ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
async function apiFetch(url, options = {}) {
    const res = await fetch(url, {
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
        ...options,
    });
    if (res.status === 401) {
        location.replace('/auth/login?redirect=' + encodeURIComponent(location.pathname));
        throw new Error('未登录');
    }
    const json = await res.json();
    if (!res.ok || json.status !== 'success') {
        throw new Error(json.error?.message || json.message || '请求失败');
    }
    return json.data;
}

async function loadUsers() {
    try {
        const users = await apiFetch('/auth/api/admin/users');
        const tbody = document.getElementById('usersTbody');
        tbody.innerHTML = users.map((u) => {
            const isAdmin = u.role === 'admin';
            const stats = u.stats || {};
            const lastLogin = u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString() : '从未登录';
            return '<tr>' +
                '<td><strong>' + escapeHtmlClient(u.displayName || u.username) + '</strong><div class="mono" style="color:var(--muted)">@' + escapeHtmlClient(u.username) + '</div></td>' +
                '<td><span class="badge ' + (isAdmin ? 'badge-admin' : 'badge-user') + '">' + (isAdmin ? '管理员' : '普通用户') + '</span></td>' +
                '<td><span class="badge ' + (u.disabled ? 'badge-off' : 'badge-ok') + '">' + (u.disabled ? '已禁用' : '正常') + '</span></td>' +
                '<td>' + (stats.subs || 0) + ' / ' + (stats.collections || 0) + ' / ' + (stats.files || 0) + ' / ' + (stats.links || 0) + '</td>' +
                '<td style="font-size:12px;color:var(--muted)">' + escapeHtmlClient(lastLogin) + '</td>' +
                '<td><div class="actions">' +
                  '<button class="btn btn-secondary btn-sm" type="button" data-action="resetPwd" data-id="' + escapeHtmlClient(u.id) + '" data-name="' + escapeHtmlClient(u.username) + '">改密</button>' +
                  '<button class="btn btn-secondary btn-sm" type="button" data-action="rotateKey" data-id="' + escapeHtmlClient(u.id) + '">换密钥</button>' +
                  (!isAdmin ? '<button class="btn btn-secondary btn-sm" type="button" data-action="toggle" data-id="' + escapeHtmlClient(u.id) + '" data-disabled="' + (!u.disabled) + '">' + (u.disabled ? '启用' : '禁用') + '</button>' : '') +
                  (!isAdmin ? '<button class="btn btn-danger btn-sm" type="button" data-action="delete" data-id="' + escapeHtmlClient(u.id) + '" data-name="' + escapeHtmlClient(u.username) + '">删除</button>' : '') +
                '</div></td>' +
              '</tr>';
        }).join('');
    } catch (err) {
        showAlert(err.message, 'error');
    }
}

document.getElementById('createUserForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
        await apiFetch('/auth/api/admin/users', {
            method: 'POST',
            body: JSON.stringify({
                username: document.getElementById('newUsername').value.trim(),
                displayName: document.getElementById('newDisplayName').value.trim(),
                password: document.getElementById('newUserPassword').value,
            }),
        });
        document.getElementById('createUserForm').reset();
        showAlert('用户创建成功', 'success');
        await loadUsers();
    } catch (err) {
        showAlert(err.message, 'error');
    }
});

document.getElementById('usersTbody').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const id = btn.dataset.id;
    try {
        if (action === 'toggle') {
            await apiFetch('/auth/api/admin/users/' + encodeURIComponent(id), {
                method: 'PATCH',
                body: JSON.stringify({ disabled: btn.dataset.disabled === 'true' }),
            });
            showAlert('用户状态已更新', 'success');
            await loadUsers();
        } else if (action === 'resetPwd') {
            const pwd = prompt('请输入用户 ' + btn.dataset.name + ' 的新密码（至少 6 位）：');
            if (!pwd) return;
            await apiFetch('/auth/api/admin/users/' + encodeURIComponent(id), {
                method: 'PATCH',
                body: JSON.stringify({ password: pwd }),
            });
            showAlert('已重置密码', 'success');
        } else if (action === 'rotateKey') {
            if (!confirm('确定重置该用户的个人订阅密钥？')) return;
            await apiFetch('/auth/api/admin/users/' + encodeURIComponent(id), {
                method: 'PATCH',
                body: JSON.stringify({ rotateSubKey: true }),
            });
            showAlert('已重置订阅密钥', 'success');
            await loadUsers();
        } else if (action === 'delete') {
            if (!confirm('确定彻底删除用户 ' + btn.dataset.name + ' 及其所有订阅与统一链接数据？此操作不可恢复！')) return;
            await apiFetch('/auth/api/admin/users/' + encodeURIComponent(id), { method: 'DELETE' });
            showAlert('用户已删除', 'success');
            await loadUsers();
        }
    } catch (err) {
        showAlert(err.message, 'error');
    }
});

document.getElementById('logoutBtn').addEventListener('click', async () => {
    await fetch('/auth/api/logout', { method: 'POST', credentials: 'same-origin' });
    location.replace('/auth/login');
});

loadUsers();`;

    return renderShell('用户管理', body, script);
}

export function injectFrontendAuthBootstrap(html, user) {
    const authData = {
        userId: user.id,
        username: user.username,
        displayName: user.displayName || user.username,
        role: user.role,
        subKey: user.subKey,
    };

    if (
        typeof html === 'string' &&
        html.includes('data-sub-store-console="native"')
    ) {
        const nativeScript = `<script>window.__SUB_STORE_AUTH__ = ${safeJsonForScript(
            authData,
        )};</script>`;
        if (/<head[^>]*>/i.test(html)) {
            return html.replace(/<head([^>]*)>/i, `<head$1>${nativeScript}`);
        }
        return `${nativeScript}${html}`;
    }

    const bootstrapScript = `<script>
(function () {
  var auth = ${safeJsonForScript(authData)};
  window.__SUB_STORE_AUTH__ = auth;

  function buildApiUrl(subKey) {
    return location.origin + '/u/' + subKey;
  }

  function syncUserBinding(userObj) {
    try {
      var prevUid = localStorage.getItem('__ss_auth_uid');
      var prevSubKey = localStorage.getItem('__ss_auth_subkey');
      var targetApi = buildApiUrl(userObj.subKey);
      var params = new URLSearchParams(location.search);
      var currentApiParam = params.get('api');
      if (prevUid !== userObj.userId || prevSubKey !== userObj.subKey) {
        if (prevUid && prevUid !== userObj.userId) {
          localStorage.clear();
        }
        localStorage.setItem('__ss_auth_uid', userObj.userId);
        localStorage.setItem('__ss_auth_subkey', userObj.subKey);
        if (currentApiParam !== targetApi) {
          location.replace('/?api=' + encodeURIComponent(targetApi));
          return true;
        }
      }
    } catch (e) {}
    return false;
  }

  if (syncUserBinding(auth)) {
    return;
  }

  function redirectToLogin() {
    location.replace('/auth/login?redirect=' + encodeURIComponent(location.pathname + location.search));
  }

  function isProtectedApiUrl(rawUrl) {
    try {
      var u = new URL(String(rawUrl), location.origin);
      if (u.origin !== location.origin) return false;
      return u.pathname.startsWith('/api/') || u.pathname.startsWith('/u/') || u.pathname.startsWith('/auth/api/');
    } catch (e) {
      return false;
    }
  }

  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      var url = typeof input === 'string' ? input : (input && input.url ? input.url : '');
      return origFetch(input, init).then(function (resp) {
        if (resp && resp.status === 401 && isProtectedApiUrl(url)) {
          redirectToLogin();
        }
        return resp;
      });
    };
  }

  if (typeof XMLHttpRequest !== 'undefined') {
    var origOpen = XMLHttpRequest.prototype.open;
    var origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      this.__ssReqUrl = url;
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      this.addEventListener('load', function () {
        if (this.status === 401 && isProtectedApiUrl(this.__ssReqUrl)) {
          redirectToLogin();
        }
      });
      return origSend.apply(this, arguments);
    };
  }

  fetch('/auth/api/me', { credentials: 'same-origin', cache: 'no-store' })
    .then(function (r) {
      if (r.status === 401) {
        redirectToLogin();
        return null;
      }
      return r.ok ? r.json() : null;
    })
    .then(function (json) {
      if (json && json.status === 'success' && json.data && json.data.user) {
        var latest = json.data.user;
        auth = {
          userId: latest.id,
          username: latest.username,
          displayName: latest.displayName || latest.username,
          role: latest.role,
          subKey: latest.subKey
        };
        window.__SUB_STORE_AUTH__ = auth;
        syncUserBinding(auth);
      }
    })
    .catch(function () {});

  function mountWidget() {
    if (!document.body || document.getElementById('sub-store-auth-widget')) return;
    var host = document.createElement('div');
    host.id = 'sub-store-auth-widget';
    host.style.cssText = 'position:fixed;top:12px;right:14px;z-index:2147483647;';
    var shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML =
      '<style>' +
      '.wrap{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;position:relative;}' +
      '.pill{display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border-radius:999px;border:1px solid rgba(148,163,184,.35);background:rgba(15,23,42,.82);color:#f8fafc;font-size:12px;font-weight:600;cursor:pointer;backdrop-filter:blur(8px);box-shadow:0 4px 14px rgba(0,0,0,.18);}' +
      '.menu{display:none;position:absolute;right:0;top:38px;min-width:170px;background:rgba(15,23,42,.95);color:#f8fafc;border:1px solid rgba(148,163,184,.3);border-radius:12px;padding:6px;box-shadow:0 10px 25px rgba(0,0,0,.3);backdrop-filter:blur(10px);}' +
      '.menu.open{display:block;}' +
      '.item{display:block;width:100%;text-align:left;padding:8px 10px;border:none;background:transparent;color:#f8fafc;font-size:12px;border-radius:8px;cursor:pointer;text-decoration:none;box-sizing:border-box;}' +
      '.item:hover{background:rgba(59,130,246,.28);}' +
      '.danger{color:#fca5a5;}' +
      '</style>' +
      '<div class="wrap">' +
        '<button class="pill" type="button" id="pillBtn"></button>' +
        '<div class="menu" id="menuBox">' +
          '<a class="item" href="/auth/account">统一订阅 &amp; 账号</a>' +
          (auth.role === 'admin' ? '<a class="item" href="/auth/admin">用户管理</a>' : '') +
          '<button class="item" type="button" id="rebindBtn">同步面板连接</button>' +
          '<button class="item danger" type="button" id="logoutBtn">退出登录</button>' +
        '</div>' +
      '</div>';

    var pillBtn = shadow.getElementById('pillBtn');
    var menuBox = shadow.getElementById('menuBox');
    pillBtn.textContent = (auth.displayName || auth.username) + ' ▾';
    pillBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      menuBox.classList.toggle('open');
    });
    document.addEventListener('click', function () {
      menuBox.classList.remove('open');
    });
    shadow.getElementById('rebindBtn').addEventListener('click', function () {
      location.replace('/?api=' + encodeURIComponent(buildApiUrl(auth.subKey)));
    });
    shadow.getElementById('logoutBtn').addEventListener('click', function () {
      fetch('/auth/api/logout', { method: 'POST', credentials: 'same-origin' }).finally(function () {
        location.replace('/auth/login');
      });
    });
    document.body.appendChild(host);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountWidget);
  } else {
    mountWidget();
  }
})();
</script>`;

    if (/<head[^>]*>/i.test(html)) {
        return html.replace(/<head([^>]*)>/i, `<head$1>${bootstrapScript}`);
    }
    return `${bootstrapScript}${html}`;
}
