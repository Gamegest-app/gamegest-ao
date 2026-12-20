// ESTADO GLOBAL E PERSISTÊNCIA MULTI-CAMADA (LocalStorage + IndexedDB + Pasta Física)
let state = {
  licensed: false,
  deviceCode: '',
  storeName: 'GameGest',
  ownerPin: '1234',
  isOwner: true,
  rates: { PS2: 10, PS3: 15, PS4: 25, PS5: 40 },
  stations: [
    { id: 1, name: 'Posto 01', gameName: '', console: 'PS4', minutes: 30, pay: 'Cash', running: false, endTime: null, remainingSec: 1800 },
    { id: 2, name: 'Posto 02', gameName: '', console: 'PS3', minutes: 30, pay: 'Cash', running: false, endTime: null, remainingSec: 1800 }
  ],
  movements: [],
  notifications: []
};

let dirHandle = null;
let currentPeriod = 'hoje';
let deferredPrompt = null;

// BANCO DE DADOS INTERNO (INDEXEDDB)
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('GameGestDB_v7', 1);
    req.onupgradeneeded = e => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('store')) db.createObjectStore('store');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveToIDB(key, val) {
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction('store', 'readwrite');
    tx.objectStore('store').put(val, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('Falha ao gravar no armazenamento local.'));
    tx.onabort = () => reject(tx.error || new Error('Gravação local cancelada.'));
  });
}

async function loadFromIDB(key) {
  try {
    const db = await openDB();
    return await new Promise(res => {
      const req = db.transaction('store', 'readonly').objectStore('store').get(key);
      req.onsuccess = () => res(req.result);
      req.onerror = () => res(null);
    });
  } catch (e) { return null; }
}

// GRAVAÇÃO DIRETA NA PASTA FÍSICA DO DISPOSITIVO
async function writeToPhysicalFolder() {
  if (!dirHandle) return;
  try {
    const perm = await dirHandle.queryPermission({ mode: 'readwrite' });
    if (perm !== 'granted') return;
    const fileHandle = await dirHandle.getFileHandle('gamegest_dados.json', { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(JSON.stringify(state, null, 2));
    await writable.close();
  } catch (e) { console.warn('Aviso ao gravar na pasta:', e); }
}

async function persistState() {
  const snapshot = JSON.stringify(state);
  try { localStorage.setItem('gamegest_state_v7', snapshot); } catch (e) { console.warn('LocalStorage indisponível:', e); }
  try { await saveToIDB('appState', state); } catch (e) { console.warn('IndexedDB indisponível:', e); }
  await writeToPhysicalFolder();
}

async function grantFolderAccess() {
  if (!('showDirectoryPicker' in window)) {
    alert('Este navegador não suporta acesso direto a pastas. Utilize o botão "Descarregar Cópia (.json)" ou abra no Google Chrome / Edge.');
    return;
  }
  try {
    dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
    await saveToIDB('dirHandle', dirHandle);
    try {
      const existingFile = await dirHandle.getFileHandle('gamegest_dados.json');
      const file = await existingFile.getFile();
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (parsed && Array.isArray(parsed.movements) && parsed.movements.length > state.movements.length) {
        if (confirm('Foi encontrado um histórico anterior na pasta selecionada. Deseja carregar esses registos?')) {
          const keepCode = state.deviceCode;
          const keepLic = state.licensed;
          state = { ...state, ...parsed, deviceCode: keepCode, licensed: keepLic };
        }
      }
    } catch (e) {}
    await persistState();
    updateFolderStatusUI(true);
    addNotification('Pasta de armazenamento interno vinculada com sucesso.');
  } catch (e) {
    if (e.name !== 'AbortError') alert('Não foi possível conceder acesso à pasta.');
  }
}

function updateFolderStatusUI(linked) {
  const badge = document.getElementById('folder-badge');
  const ind = document.getElementById('storage-indicator');
  if (linked) {
    badge.textContent = 'Pasta Vinculada (Ativo)';
    badge.style.background = 'rgba(16,185,129,0.18)';
    badge.style.color = '#6ee7b7';
    ind.textContent = 'Gravação em Pasta: Ativa';
    ind.style.color = '#10b981';
  }
}

// LICENCIAMENTO DIGITAL V5 — Ed25519 (validação offline)
function base64UrlToBytes(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, ch => ch.charCodeAt(0));
}

async function loadLicensePublicConfig() {
  const response = await fetch('./license-public-key.json', { cache: 'no-store' });
  if (!response.ok) throw new Error('Ficheiro de chave pública não encontrado.');
  const config = await response.json();
  if (config.algorithm !== 'Ed25519' || !config.publicKey || !config.keyId) {
    throw new Error('A chave pública V5 ainda não foi configurada pelo administrador.');
  }
  return config;
}

async function verifyV5License(token, expectedDevice = state.deviceCode) {
  if (!window.crypto?.subtle) throw new Error('Este navegador não suporta a validação criptográfica necessária.');
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 3 || parts[0] !== 'GG5') throw new Error('Formato de licença V5 inválido.');
  const payloadBytes = base64UrlToBytes(parts[1]);
  const signature = base64UrlToBytes(parts[2]);
  const payloadText = new TextDecoder().decode(payloadBytes);
  const payload = JSON.parse(payloadText);
  const config = await loadLicensePublicConfig();
  if (payload.v !== 5 || payload.product !== 'GameGest') throw new Error('Licença destinada a outro produto ou versão.');
  if (payload.keyId !== config.keyId) throw new Error('A licença não pertence à identidade criptográfica instalada.');
  if (payload.device !== expectedDevice) throw new Error('Esta licença pertence a outro dispositivo.');
  if (!['lifetime', 'monthly', 'annual'].includes(payload.plan)) throw new Error('Plano de licença inválido.');
  if (!payload.licenseId || !Number.isFinite(payload.issuedAt)) throw new Error('Dados da licença incompletos.');
  if (payload.issuedAt > Date.now() + 5 * 60 * 1000) throw new Error('Data de emissão inválida.');
  if (payload.expiresAt !== null && (!Number.isFinite(payload.expiresAt) || Date.now() > payload.expiresAt)) {
    throw new Error('Esta licença expirou. Contacte o administrador para renovação.');
  }
  const publicKey = await crypto.subtle.importKey(
    'raw', base64UrlToBytes(config.publicKey), { name: 'Ed25519' }, false, ['verify']
  );
  const valid = await crypto.subtle.verify(
    { name: 'Ed25519' }, publicKey, signature, payloadBytes
  );
  if (!valid) throw new Error('Assinatura digital inválida. A licença pode ter sido alterada.');
  return payload;
}

function copyDeviceCode() {
  const value = state.deviceCode;
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(value).then(
      () => alert('Código copiado: ' + value),
      () => alert('Copie o código: ' + value)
    );
  } else {
    alert('Código do dispositivo: ' + value);
  }
}

async function activateLicense() {
  const raw = document.getElementById('license-input').value.trim();
  const err = document.getElementById('license-error');
  err.style.display = 'none';
  try {
    const payload = await verifyV5License(raw, state.deviceCode);
    state.licenseToken = raw;
    state.licenseInfo = {
      licenseId: payload.licenseId,
      plan: payload.plan,
      expiresAt: payload.expiresAt,
      establishment: payload.establishment || ''
    };
    state.licensed = true;
    await persistState();
    document.getElementById('lock-screen').style.display = 'none';
    document.getElementById('app-container').style.display = 'flex';
    renderAll();
  } catch (error) {
    err.textContent = error.message || 'Não foi possível validar a licença.';
    err.style.display = 'block';
  }
}

// NAVEGAÇÃO E MODO DONO
function toggleSidebar(open) {
  document.getElementById('sidebar').classList.toggle('open', open);
  document.getElementById('sidebar-overlay').classList.toggle('open', open);
}

function switchTab(tab) {
  if (!state.isOwner && (tab === 'caixa' || tab === 'ajustes')) {
    openPinModal();
    return;
  }
  document.querySelectorAll('.tab-section').forEach(s => s.classList.remove('active'));
  document.getElementById('tab-' + tab).classList.add('active');
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  const titles = { consolas: 'Postos e Consolas', lancar: 'Lançamento Manual', caixa: 'Caixa e Gráficos', ajustes: 'Ajustes e Armazenamento' };
  document.getElementById('page-title').textContent = titles[tab];
  toggleSidebar(false);
  if (tab === 'caixa') renderCaixaAndCharts();
}

function toggleRole() {
  if (state.isOwner) {
    state.isOwner = false;
    persistState();
    updateRoleUI();
    switchTab('consolas');
  } else {
    openPinModal();
  }
}

function openPinModal() {
  document.getElementById('pin-verify-input').value = '';
  document.getElementById('pin-verify-error').style.display = 'none';
  document.getElementById('pin-modal').style.display = 'flex';
}

function closePinModal() { document.getElementById('pin-modal').style.display = 'none'; }

function verifyPin() {
  const val = document.getElementById('pin-verify-input').value.trim();
  if (val === state.ownerPin) {
    state.isOwner = true;
    persistState();
    closePinModal();
    updateRoleUI();
  } else {
    document.getElementById('pin-verify-error').style.display = 'block';
  }
}

function updateRoleUI() {
  const btn = document.getElementById('role-btn');
  btn.textContent = state.isOwner ? 'Modo Dono' : 'Modo Funcionário';
  btn.style.background = state.isOwner ? 'rgba(37,99,235,0.18)' : 'rgba(245,158,11,0.18)';
  btn.style.color = state.isOwner ? '#93c5fd' : '#fcd34d';
  document.getElementById('nav-caixa').style.opacity = state.isOwner ? '1' : '0.45';
  document.getElementById('nav-ajustes').style.opacity = state.isOwner ? '1' : '0.45';
}

// NOTIFICAÇÕES E ALERTA SONORO
function playAlertTone() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [880, 1100, 880].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(ctx.currentTime + i * 0.25);
      osc.stop(ctx.currentTime + i * 0.25 + 0.18);
    });
  } catch (e) {}
}

function addNotification(msg) {
  const time = new Date().toLocaleTimeString('pt-AO', { hour: '2-digit', minute: '2-digit' });
  state.notifications.unshift({ id: Date.now(), text: msg, time, unread: true });
  if (state.notifications.length > 25) state.notifications.pop();
  renderNotifications();
  persistState();
}

function renderNotifications() {
  const unreadCount = state.notifications.filter(n => n.unread).length;
  const badge = document.getElementById('notif-badge');
  badge.textContent = unreadCount;
  badge.style.display = unreadCount > 0 ? 'flex' : 'none';
  const list = document.getElementById('notif-list');
  if (!state.notifications.length) {
    list.innerHTML = '<div class="notif-item" style="color:var(--text-muted); text-align:center;">Sem alertas recentes.</div>';
    return;
  }
  list.innerHTML = state.notifications.map(n => `
    <div class="notif-item ${n.unread ? 'unread' : ''}">
      <div style="color:var(--text-muted); font-size:10px;">${n.time}</div>
      <div>${n.text}</div>
    </div>
  `).join('');
}

function toggleNotifDropdown() {
  const dd = document.getElementById('notif-dropdown');
  const isOpen = dd.style.display === 'block';
  dd.style.display = isOpen ? 'none' : 'block';
  if (!isOpen) {
    state.notifications.forEach(n => n.unread = false);
    renderNotifications();
    persistState();
  }
}

function clearNotifications() {
  state.notifications = [];
  renderNotifications();
  persistState();
}

function dismissAlertBanner() {
  document.getElementById('system-alert-banner').style.display = 'none';
}

// GESTÃO DE POSTOS E CRONÓMETROS
function buildMinuteOptions(selected) {
  let opts = '';
  for (let m = 1; m <= 180; m++) {
    opts += `<option value="${m}" ${m === selected ? 'selected' : ''}>${m} min</option>`;
  }
  return opts;
}

function renderStations() {
  const grid = document.getElementById('stations-grid');
  grid.innerHTML = state.stations.map(st => {
    const rate = state.rates[st.console] || 15;
    const total = st.minutes * rate;
    const mins = Math.floor(st.remainingSec / 60);
    const secs = st.remainingSec % 60;
    const timeStr = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    const finished = !st.running && st.remainingSec === 0;
    return `
      <div class="card" data-station-card="${st.id}" style="border-color: ${finished ? 'var(--warning)' : st.running ? 'var(--primary)' : 'var(--border)'};">
        <div class="card-title">
          <span>${st.name}</span>
          ${state.stations.length > 1 && !st.running ? `<button class="btn btn-danger btn-sm" onclick="removeStation(${st.id})">Remover</button>` : `<span style="font-size:11px; color:${st.running ? '#38bdf8' : 'var(--text-muted)'};">${st.running ? 'Em Sessão' : finished ? 'Tempo Esgotado' : 'Disponível'}</span>`}
        </div>
        <div style="margin:10px 0 8px;">
          <label style="display:block;font-size:11px;color:var(--text-muted);margin-bottom:5px;">Jogo a cronometrar neste posto</label>
          <input class="input" type="text" maxlength="60" placeholder="Ex.: FIFA 26, GTA V, Mortal Kombat..." value="${String(st.gameName || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}" ${st.running ? 'disabled' : ''} onchange="updateStation(${st.id}, 'gameName', this.value.trim())">
        </div>
        <div data-station-timer="${st.id}" style="font-size: 32px; font-weight: 800; text-align: center; margin: 12px 0; font-variant-numeric: tabular-nums; color: ${finished ? 'var(--warning)' : '#fff'};">${timeStr}</div>
        <div style="text-align: center; font-size: 13px; color: var(--success); font-weight: 600; margin-bottom: 14px;">Valor da Sessão: ${total.toLocaleString('pt-AO')} Kz</div>
        <div style="display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 8px; margin-bottom: 12px;">
          <select class="input" style="padding:8px;" ${st.running ? 'disabled' : ''} onchange="updateStation(${st.id}, 'console', this.value)">
            ${['PS2','PS3','PS4','PS5'].map(c => `<option value="${c}" ${st.console === c ? 'selected' : ''}>${c}</option>`).join('')}
          </select>
          <select class="input" style="padding:8px;" ${st.running ? 'disabled' : ''} onchange="updateStation(${st.id}, 'minutes', parseInt(this.value))">
            ${buildMinuteOptions(st.minutes)}
          </select>
          <select class="input" style="padding:8px;" ${st.running ? 'disabled' : ''} onchange="updateStation(${st.id}, 'pay', this.value)">
            ${['Cash','Express','TPA'].map(p => `<option value="${p}" ${st.pay === p ? 'selected' : ''}>${p}</option>`).join('')}
          </select>
        </div>
        ${!st.running ? `
          <button class="btn btn-primary" style="width:100%;" onclick="startStation(${st.id})">Iniciar Sessão</button>
        ` : `
          <button class="btn btn-success" style="width:100%;" onclick="finishStation(${st.id}, true)">Encerrar e Registar no Caixa</button>
        `}
      </div>
    `;
  }).join('');
}

function addStation() {
  const nextNum = state.stations.length + 1;
  state.stations.push({ id: Date.now(), name: `Posto ${String(nextNum).padStart(2, '0')}`, gameName: '', console: 'PS4', minutes: 30, pay: 'Cash', running: false, endTime: null, remainingSec: 1800 });
  persistState();
  renderStations();
}

function removeStation(id) {
  state.stations = state.stations.filter(s => s.id !== id);
  persistState();
  renderStations();
}

function updateStation(id, field, val) {
  const st = state.stations.find(s => s.id === id);
  if (!st) return;
  st[field] = val;
  if (field === 'minutes') st.remainingSec = val * 60;
  persistState();
  renderStations();
}

function startStation(id) {
  const st = state.stations.find(s => s.id === id);
  if (!st) return;
  st.running = true;
  st.endTime = Date.now() + st.minutes * 60 * 1000;
  persistState();
  renderStations();
}

function finishStation(id, manual) {
  const st = state.stations.find(s => s.id === id);
  if (!st || !st.running) return;
  const rate = state.rates[st.console] || 15;
  const value = st.minutes * rate;
  state.movements.unshift({
    id: Date.now(),
    date: new Date().toISOString(),
    type: 'entrada',
    cat: `Sessão ${st.console}`,
    desc: `${st.name}${st.gameName ? ' — ' + st.gameName : ''} (${st.minutes} min)`,
    pay: st.pay,
    val: value,
    console: st.console
  });
  st.running = false;
  st.endTime = null;
  st.remainingSec = st.minutes * 60;
  persistState();
  renderStations();
  renderRecentMovements();
  renderCaixaAndCharts();
  if (manual) addNotification(`Sessão concluída no ${st.name} (${st.console}): +${value.toLocaleString('pt-AO')} Kz.`);
}

// TICK DO CRONÓMETRO GLOBAL
// Atualiza apenas o texto do cronómetro. Não recria os cartões a cada segundo,
// para não fechar os menus nativos (especialmente o seletor de minutos) durante a escolha.
setInterval(() => {
  state.stations.forEach(st => {
    if (!st.running || !st.endTime) return;
    const diff = Math.max(0, Math.ceil((st.endTime - Date.now()) / 1000));
    st.remainingSec = diff;
    const timer = document.querySelector(`[data-station-timer="${st.id}"]`);
    if (timer) {
      const mins = Math.floor(diff / 60);
      const secs = diff % 60;
      timer.textContent = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    }
    if (diff === 0) {
      playAlertTone();
      const banner = document.getElementById('system-alert-banner');
      document.getElementById('system-alert-text').textContent = `Aviso do Sistema: O tempo da sessão terminou no ${st.name} (${st.console}).`;
      banner.style.display = 'flex';
      finishStation(st.id, false);
      addNotification(`Tempo esgotado no ${st.name} (${st.console})! Registo efetuado no caixa.`);
    }
  });
}, 1000);

// LANÇAMENTOS MANUAIS
function updateCategoryOptions() {
  const type = document.getElementById('mov-type').value;
  const cats = type === 'entrada'
    ? ['Lanches e Bebidas', 'Torneio / Campeonato', 'Outros Ganhos']
    : [
        'Gasóleo / Combustível', 'Energia (ENDE)', 'Água', 'Internet', 'Lanche / Alimentação',
        'Salários / Pagamentos', 'Manutenção de Consolas', 'Reparação de Comandos',
        'Compra de Jogos / Acessórios', 'Limpeza e Higiene', 'Aluguer', 'Transporte',
        'Impostos / Taxas', 'Material de Escritório', 'Segurança', 'Retirada do Proprietário',
        'Outras Despesas'
      ];
  document.getElementById('mov-cat').innerHTML = cats.map(c => `<option value="${c}">${c}</option>`).join('');
}

function saveManualMovement() {
  const type = document.getElementById('mov-type').value;
  const cat = document.getElementById('mov-cat').value;
  const desc = document.getElementById('mov-desc').value.trim() || cat;
  const pay = document.getElementById('mov-pay').value;
  const val = parseFloat(document.getElementById('mov-val').value);
  if (!val || val <= 0) return alert('Introduza um valor válido em Kwanzas.');
  state.movements.unshift({ id: Date.now(), date: new Date().toISOString(), type, cat, desc, pay, val });
  document.getElementById('mov-desc').value = '';
  document.getElementById('mov-val').value = '';
  persistState();
  renderRecentMovements();
  alert('Registo guardado com sucesso.');
}

function renderRecentMovements() {
  const box = document.getElementById('recent-movements-list');
  const items = state.movements.slice(0, 15);
  if (!items.length) {
    box.innerHTML = '<p style="font-size:13px; color:var(--text-muted);">Ainda não existem registos gravados.</p>';
    return;
  }
  box.innerHTML = items.map(m => `
    <div style="display:flex; justify-content:space-between; align-items:center; padding:10px 0; border-bottom:1px solid var(--border); font-size:13px;">
      <div>
        <strong>${m.desc}</strong>
        <div style="font-size:11px; color:var(--text-muted);">${new Date(m.date).toLocaleString('pt-AO')} • ${m.pay}</div>
      </div>
      <strong style="color:${m.type === 'entrada' ? 'var(--success)' : 'var(--danger)'};">${m.type === 'entrada' ? '+' : '-'}${m.val.toLocaleString('pt-AO')} Kz</strong>
    </div>
  `).join('');
}

// CAIXA E GRÁFICOS
function setPeriodFilter(p) {
  currentPeriod = p;
  document.querySelectorAll('.period-btn').forEach(b => {
    b.className = b.dataset.period === p ? 'btn btn-primary btn-sm period-btn' : 'btn btn-outline btn-sm period-btn';
  });
  renderCaixaAndCharts();
}

function getFilteredMovements() {
  const now = new Date();
  return state.movements.filter(m => {
    const d = new Date(m.date);
    if (currentPeriod === 'hoje') return d.toDateString() === now.toDateString();
    if (currentPeriod === 'mes') return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear();
    return true;
  });
}

function renderCaixaAndCharts() {
  const list = getFilteredMovements();
  let totalIn = 0, totalOut = 0, sessions = 0;
  let cash = 0, express = 0, tpa = 0;
  const byConsole = { PS2: 0, PS3: 0, PS4: 0, PS5: 0 };

  list.forEach(m => {
    const value = Number(m.val) || 0;
    if (m.type === 'entrada') {
      totalIn += value;
      if (m.pay === 'Cash') cash += value;
      if (m.pay === 'Express') express += value;
      if (m.pay === 'TPA') tpa += value;
      if (m.console && byConsole[m.console] !== undefined) {
        byConsole[m.console] += value;
        sessions++;
      }
    } else if (m.type === 'saida') {
      totalOut += value;
      if (m.pay === 'Cash') cash -= value;
      if (m.pay === 'Express') express -= value;
      if (m.pay === 'TPA') tpa -= value;
    }
  });

  const net = totalIn - totalOut;
  const money = value => `${Math.round(value).toLocaleString('pt-AO')} Kz`;
  document.getElementById('stat-in').textContent = money(totalIn);
  document.getElementById('stat-out').textContent = money(totalOut);
  document.getElementById('stat-net').textContent = money(net);
  document.getElementById('stat-sessions').textContent = sessions;
  document.getElementById('pay-cash').textContent = money(cash);
  document.getElementById('pay-express').textContent = money(express);
  document.getElementById('pay-tpa').textContent = money(tpa);

  // Gráficos SVG nativos: sem bibliotecas/CDN, portanto funcionam totalmente offline.
  const flow = document.getElementById('chart-cashflow');
  const maxFlow = Math.max(totalIn, totalOut, 1);
  const flowRows = [
    { label: 'Entradas', value: totalIn, color: '#22c55e', pct: totalIn / maxFlow * 100 },
    { label: 'Saídas', value: totalOut, color: '#fb7185', pct: totalOut / maxFlow * 100 }
  ];
  flow.innerHTML = `
    <div class="pro-chart-summary">
      <div><span>Saldo do período</span><strong class="${net >= 0 ? 'positive' : 'negative'}">${money(net)}</strong></div>
      <span class="pro-chart-period">${currentPeriod === 'hoje' ? 'Hoje' : currentPeriod === 'mes' ? 'Este mês' : 'Todo o histórico'}</span>
    </div>
    <div class="pro-bars">
      ${flowRows.map(row => `
        <div class="pro-bar-row">
          <div class="pro-bar-heading"><span><i style="background:${row.color}"></i>${row.label}</span><b>${money(row.value)}</b></div>
          <div class="pro-bar-track"><div class="pro-bar-fill" style="width:${row.pct.toFixed(2)}%;background:${row.color}"></div></div>
        </div>`).join('')}
    </div>
    <div class="pro-chart-foot"><span><i class="dot-in"></i> Entradas</span><span><i class="dot-out"></i> Saídas</span></div>`;

  const consoleBox = document.getElementById('chart-consoles');
  const consoles = Object.entries(byConsole);
  const maxCon = Math.max(...consoles.map(([, value]) => value), 1);
  const grandTotal = consoles.reduce((sum, [, value]) => sum + value, 0);
  consoleBox.innerHTML = `
    <div class="console-chart-total"><span>Receita total das consolas</span><strong>${money(grandTotal)}</strong></div>
    <div class="console-bars">
      ${consoles.map(([name, value]) => {
        const pct = grandTotal ? value / grandTotal * 100 : 0;
        const height = value ? Math.max(8, value / maxCon * 100) : 3;
        return `<div class="console-bar-item" title="${name}: ${money(value)}">
          <div class="console-bar-value">${pct.toFixed(0)}%</div>
          <div class="console-bar-column"><div style="height:${height.toFixed(1)}%"></div></div>
          <b>${name}</b><small>${money(value)}</small>
        </div>`;
      }).join('')}
    </div>`;
}

function sendWhatsAppReport() {
  const net = document.getElementById('stat-net').textContent;
  const cash = document.getElementById('pay-cash').textContent;
  const express = document.getElementById('pay-express').textContent;
  const msg = `*FECHO DE CAIXA - ${state.storeName.toUpperCase()}*\nPeríodo: ${currentPeriod.toUpperCase()}\nSaldo Líquido: ${net}\nGaveta (Cash): ${cash}\nMulticaixa Express: ${express}`;
  window.open('https://wa.me/?text=' + encodeURIComponent(msg), '_blank');
}

// AJUSTES, PIN E BACKUP MANUAL
function saveSettings() {
  const name = document.getElementById('cfg-store-name').value.trim();
  if (name) state.storeName = name;
  ['PS2', 'PS3', 'PS4', 'PS5'].forEach(c => {
    const v = parseFloat(document.getElementById('rate-' + c).value);
    if (v > 0) state.rates[c] = v;
  });
  persistState();
  document.getElementById('sidebar-store-name').textContent = state.storeName;
  renderStations();
  alert('Configurações guardadas com sucesso.');
}

function changeOwnerPin() {
  const oldP = document.getElementById('pin-old').value.trim();
  const newP = document.getElementById('pin-new').value.trim();
  const confP = document.getElementById('pin-confirm').value.trim();
  if (oldP !== state.ownerPin) return alert('O PIN atual está incorreto.');
  if (!/^\d{4,6}$/.test(newP)) return alert('O novo PIN deve ter entre 4 e 6 números.');
  if (newP !== confP) return alert('A confirmação do novo PIN não coincide.');
  state.ownerPin = newP;
  persistState();
  document.getElementById('pin-old').value = '';
  document.getElementById('pin-new').value = '';
  document.getElementById('pin-confirm').value = '';
  alert('PIN de segurança atualizado com sucesso.');
}

function exportBackupJSON() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `backup_gamegest_${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
}

function importBackupJSON(e) {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = async ev => {
    try {
      const parsed = JSON.parse(ev.target.result);
      if (parsed && Array.isArray(parsed.movements)) {
        state = { ...state, ...parsed, deviceCode: state.deviceCode, licensed: state.licensed };
        await persistState();
        renderAll();
        alert('Cópia de segurança restaurada com sucesso.');
      }
    } catch (err) {
      alert('Ficheiro inválido.');
    }
  };
  reader.readAsText(file);
}

function renderAll() {
  document.getElementById('sidebar-store-name').textContent = state.storeName;
  document.getElementById('cfg-store-name').value = state.storeName;
  ['PS2', 'PS3', 'PS4', 'PS5'].forEach(c => document.getElementById('rate-' + c).value = state.rates[c]);
  updateRoleUI();
  updateCategoryOptions();
  renderStations();
  renderRecentMovements();
  renderNotifications();
  renderCaixaAndCharts();
}

// INICIALIZAÇÃO DO SISTEMA
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  deferredPrompt = e;
  const btn = document.getElementById('install-pwa-btn');
  if (btn) btn.textContent = '↓ Instalar App';
});

window.addEventListener('appinstalled', () => {
  deferredPrompt = null;
  const btn = document.getElementById('install-pwa-btn');
  if (btn) { btn.textContent = 'App instalado'; btn.disabled = true; }
});

async function installPWA() {
  if (deferredPrompt) {
    deferredPrompt.prompt();
    try { await deferredPrompt.userChoice; } catch (e) {}
    deferredPrompt = null;
    return;
  }
  const ua = navigator.userAgent || '';
  const isIOS = /iPad|iPhone|iPod/.test(ua) && !window.MSStream;
  const isMacSafari = /Safari/.test(ua) && !/Chrome|CriOS|Edg/.test(ua);
  if (window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone) {
    alert('O GameGest já está instalado neste dispositivo.');
  } else if (isIOS || isMacSafari) {
    alert('Para instalar o GameGest: no Safari, abra o menu Partilhar e escolha “Adicionar ao Ecrã Principal”.');
  } else {
    alert('Para instalar o GameGest: abra esta página no Google Chrome ou Microsoft Edge, confirme que está em HTTPS e use o menu do navegador → “Instalar GameGest” ou “Instalar aplicação”. Se a opção não aparecer, actualize a página e verifique se o navegador permite a instalação de aplicações.');
  }
}

(async function init() {
  if (navigator.storage && navigator.storage.persist) {
    try { await navigator.storage.persist(); } catch (e) {}
  }
  const idbState = await loadFromIDB('appState');
  let lsState = null;
  try {
    const lsRaw = localStorage.getItem('gamegest_state_v7');
    lsState = lsRaw ? JSON.parse(lsRaw) : null;
  } catch (e) {
    console.warn('Estado local inválido; será tentada a recuperação pelo IndexedDB.', e);
  }
  const saved = (idbState && (!lsState || (idbState.movements?.length || 0) >= (lsState.movements?.length || 0))) ? idbState : lsState;

  if (saved && typeof saved === 'object') state = { ...state, ...saved };
  if (!Array.isArray(state.stations)) state.stations = [];
  state.stations = state.stations.map((st, index) => {
    const minutes = Math.min(180, Math.max(1, Number(st.minutes) || 30));
    return { ...st, id: st.id ?? (index + 1), name: st.name || `Posto ${String(index + 1).padStart(2, '0')}`, gameName: String(st.gameName || ''), console: ['PS2','PS3','PS4','PS5'].includes(st.console) ? st.console : 'PS4', minutes, pay: ['Cash','Express','TPA'].includes(st.pay) ? st.pay : 'Cash', running: Boolean(st.running), endTime: Number(st.endTime) || null, remainingSec: Math.max(0, Number(st.remainingSec ?? minutes * 60) || 0) };
  });
  if (!Array.isArray(state.movements)) state.movements = [];
  if (!Array.isArray(state.notifications)) state.notifications = [];
  if (!state.deviceCode) {
    const rand = Math.floor(1000 + Math.random() * 9000);
    state.deviceCode = `ANG-${rand}`;
    await persistState();
  }

  const savedHandle = await loadFromIDB('dirHandle');
  if (savedHandle) {
    dirHandle = savedHandle;
    updateFolderStatusUI(true);
  }

  document.getElementById('display-device-code').textContent = state.deviceCode;
  let canOpen = Boolean(state.licensed && !state.licenseToken); // instalações V1 já activadas são preservadas
  if (state.licenseToken) {
    try {
      const payload = await verifyV5License(state.licenseToken, state.deviceCode);
      state.licensed = true;
      state.licenseInfo = {
        licenseId: payload.licenseId,
        plan: payload.plan,
        expiresAt: payload.expiresAt,
        establishment: payload.establishment || ''
      };
      canOpen = true;
    } catch (error) {
      state.licensed = false;
      state.licenseInfo = null;
      console.warn('Licença digital não validada:', error);
      await persistState();
    }
  }
  if (canOpen) {
    document.getElementById('lock-screen').style.display = 'none';
    document.getElementById('app-container').style.display = 'flex';
    renderAll();
  }

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
})();
