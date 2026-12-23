// ===================================
// PETFEEDER APPLICATION LOGIC
// ===================================

// Global state
let state = {
    user: null,
    devices: [],
    pets: [],
    schedules: [],
    history: [],
    todayHistory: [],
    currentDevice: null,
    deviceStatus: {}, // { deviceId: { food_level, distance_cm, lastSeen } }
};

// ===================================
// SEGURANÇA: escape de HTML
// ===================================

// Todo dado que vem do banco (nome de pet/dispositivo) ou do ESP32 (pet_name,
// ip) passa por aqui antes de entrar em innerHTML. Sem isso um nome contendo
// < > " ' era injetado direto no DOM — XSS armazenado, e um pet chamado
// D'Artagnan já quebrava os botões.
function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (c) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    })[c]);
}

// Converte um valor numérico não confiável (ex.: nível de ração vindo do
// dispositivo) para um número seguro dentro de uma faixa, ou null.
function safeNumber(value, min, max) {
    if (value === undefined || value === null || value === '') return null;
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return Math.max(min, Math.min(max, n));
}

// ===================================
// INITIALIZATION
// ===================================

// Check authentication on load
window.addEventListener('DOMContentLoaded', async () => {
    const token = localStorage.getItem(CONFIG.STORAGE_KEYS.ACCESS_TOKEN);

    if (!token) {
        // Not logged in, redirect to login
        window.location.href = 'login.html';
        return;
    }

    // Initialize app
    await initializeApp();
});

async function initializeApp() {
    try {
        // Load user data
        await loadUserData();

        // Connect WebSocket
        connectWebSocket();

        // Load initial data
        await loadAllData();

        // Setup clock
        updateClock();
        setInterval(updateClock, 1000);

        // Update connection status
        updateConnectionStatus();

    } catch (error) {
        console.error('Initialization error:', error);
        showToast('Erro ao inicializar aplicação', 'error');

        // Erro de autenticação: sair. Antes checava a string da mensagem
        // procurando "401", o que praticamente nunca casava.
        if (error.status === 401 || error.status === 403) {
            logout();
        }
    }
}

// ===================================
// USER & AUTH
// ===================================

async function loadUserData() {
    try {
        const result = await api.getMe();
        if (result.success) {
            state.user = result.data;
            document.getElementById('userName').textContent = state.user.name || state.user.email;
            localStorage.setItem(CONFIG.STORAGE_KEYS.USER_DATA, JSON.stringify(state.user));
        }
    } catch (error) {
        console.error('Error loading user:', error);
        throw error;
    }
}

function logout() {
    if (ws) {
        ws.disconnect();
    }

    // Avisa o servidor (revoga o token) sem bloquear o redirecionamento.
    api.logoutAPI().catch(() => { /* servidor fora do ar não impede sair */ });

    // Limpa a sessão local de forma SÍNCRONA antes de navegar: antes havia
    // corrida com o redirect e o "Sair" às vezes não deslogava de fato.
    try {
        localStorage.removeItem(CONFIG.STORAGE_KEYS.ACCESS_TOKEN);
        localStorage.removeItem(CONFIG.STORAGE_KEYS.REFRESH_TOKEN);
        localStorage.removeItem(CONFIG.STORAGE_KEYS.USER_DATA);
    } catch (e) { /* modo privado pode bloquear o storage */ }

    window.location.href = 'login.html';
}

// ===================================
// DATA LOADING
// ===================================

async function loadAllData() {
    await Promise.all([
        loadDevices(),
        loadPets(),
        loadSchedules(),
        loadHistory(),
        loadTodayHistory(),
        loadAlertSettings(),
    ]);
    // Re-renderiza cards do dashboard com histórico de hoje + próximos horários + autonomia já carregados
    renderPetCards();
    renderFoodLevels();
    // Mostra email do usuário após carregar dados
    loadUserEmail();
}

async function loadDevices() {
    try {
        const result = await api.getDevices();
        if (result.success) {
            state.devices = result.data;

            // Inicializar deviceStatus com dados do banco (food_level, distance_cm, last_seen)
            state.devices.forEach(device => {
                const prev = state.deviceStatus[device.device_id] || {};
                if (device.food_level !== null && device.food_level !== undefined) {
                    state.deviceStatus[device.device_id] = {
                        food_level: device.food_level,
                        distance_cm: device.distance_cm ?? prev.distance_cm ?? null,
                        lastSeen: device.last_seen || prev.lastSeen || null
                    };
                }
            });

            renderDevicesList();
            updateDeviceSelects();
            renderFoodLevels();
            checkLowFoodAlert();
        }
    } catch (error) {
        console.error('Error loading devices:', error);
        showToast('Erro ao carregar dispositivos', 'error');
    }
}

async function loadPets() {
    try {
        const result = await api.getPets();
        if (result.success) {
            state.pets = result.data;
            renderPetCards();
            renderPetsList();
            updatePetSelects();
        }
    } catch (error) {
        console.error('Error loading pets:', error);
        showToast('Erro ao carregar pets', 'error');
    }
}

async function loadSchedules() {
    try {
        const result = await api.getSchedules();
        if (result.success) {
            state.schedules = result.data;
            renderSchedulesList();
            renderPetCards();
        }
    } catch (error) {
        console.error('Error loading schedules:', error);
        showToast('Erro ao carregar horários', 'error');
    }
}

// Histórico recente sem filtros para o resumo diário nos cards do Dashboard
async function loadTodayHistory() {
    try {
        const result = await api.getHistory({ days: 2, limit: 200 });
        if (result.success) {
            state.todayHistory = result.data || [];
            renderPetCards();
        }
    } catch (error) {
        console.error('[TODAY_HISTORY] Erro ao carregar:', error);
    }
}

async function loadHistory() {
    try {
        const deviceId = document.getElementById('historyDeviceFilter')?.value || null;
        const petId = document.getElementById('historyPetFilter')?.value || null;
        const days = document.getElementById('historyDaysFilter')?.value || 7;

        const params = {};
        if (deviceId) params.device_id = deviceId;
        if (petId) params.pet_id = petId;
        params.days = days;

        const [result, statsResult] = await Promise.all([
            api.getHistory(params),
            api.getFeedStats(params).catch(() => null),
        ]);
        if (result.success) {
            state.history = result.data;
            renderHistoryList();
        }
        if (statsResult && statsResult.success) {
            renderHistoryStats(statsResult.data);
        }
    } catch (error) {
        console.error('[HISTORY] Erro ao carregar:', error);
        showToast('Erro ao carregar histórico', 'error');
    }
}

async function exportHistoryCsv() {
    try {
        const deviceId = document.getElementById('historyDeviceFilter')?.value || null;
        const petId = document.getElementById('historyPetFilter')?.value || null;
        const days = document.getElementById('historyDaysFilter')?.value || 7;
        const params = { days };
        if (deviceId) params.device_id = deviceId;
        if (petId) params.pet_id = petId;

        const blob = await api.downloadHistoryCsv(params);
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `petfeeder-historico-${days}d.csv`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        showToast('Histórico exportado em CSV!', 'success');
    } catch (error) {
        console.error('[CSV] Erro ao exportar:', error);
        showToast('Erro ao exportar CSV', 'error');
    }
}

function renderHistoryStats(stats) {
    const card = document.getElementById('historyStatsCard');
    const container = document.getElementById('historyStatsContent');
    if (!card || !container || !stats) return;

    const daily = Array.isArray(stats.daily) ? stats.daily : [];
    if (daily.length === 0) {
        card.style.display = 'none';
        return;
    }

    // Exibe últimos 14 dias no gráfico para manter boa leitura no mobile
    const chartDays = daily.slice(-14);
    const maxGrams = Math.max(10, ...chartDays.map(d => Number(d.total_grams || 0)));
    const barsHtml = chartDays.map(d => {
        const grams = Math.round(Number(d.total_grams || 0));
        const pct = Math.max(grams > 0 ? 8 : 2, Math.round((grams / maxGrams) * 100));
        const parts = String(d.date || '').split('-');
        const label = parts.length === 3 ? `${parts[2]}/${parts[1]}` : d.date;
        return `
            <div class="chart-bar-col" title="${esc(label)}: ${grams}g (${Number(d.feedings || 0)} refeições)">
                <span class="chart-bar-val">${grams > 0 ? `${grams}g` : ''}</span>
                <div class="chart-bar-track">
                    <div class="chart-bar-fill ${grams === 0 ? 'empty' : ''}" style="height: ${pct}%"></div>
                </div>
                <span class="chart-bar-label">${esc(label)}</span>
            </div>
        `;
    }).join('');

    container.innerHTML = `
        <div class="stats-summary-grid">
            <div class="stat-box">
                <span class="stat-label">Total (${Number(stats.days || 7)}d)</span>
                <strong class="stat-value">${Math.round(Number(stats.total_grams || 0))} g</strong>
            </div>
            <div class="stat-box">
                <span class="stat-label">Média diária</span>
                <strong class="stat-value">${Number(stats.avg_daily_grams || 0).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} g/dia</strong>
            </div>
            <div class="stat-box">
                <span class="stat-label">Refeições</span>
                <strong class="stat-value">${Number(stats.total_feedings || 0)}</strong>
            </div>
        </div>
        <figure class="history-chart-figure">
            <figcaption class="history-chart-caption">Consumo diário (g)</figcaption>
            <div class="history-chart-bars">${barsHtml}</div>
        </figure>
    `;
    card.style.display = 'block';
}

async function refreshData() {
    showToast('Atualizando dados...', 'info');
    await loadAllData();
    showToast('Dados atualizados!', 'success');
}

// ===================================
// WEBSOCKET
// ===================================

function connectWebSocket() {
    // Connect
    ws.connect();

    // Setup event handlers
    ws.on('authenticated', () => {
        console.log('WebSocket authenticated');
        updateConnectionStatus();

        // Subscribe to device topics
        if (state.devices.length > 0) {
            const topics = state.devices.map(d => `device:${d.device_id}`);
            ws.subscribe(topics);
        }
    });

    ws.on('device_status', (data) => {
        console.log('Device status update:', data);
        // Handle both formats: data.deviceId/data.status and data.data
        const statusData = data.data || data;
        const deviceId = statusData.device_id || data.deviceId;
        updateDeviceStatus(deviceId, statusData);

        // Mostra toast com o nível atualizado
        if (statusData.food_level !== undefined) {
            const device = state.devices.find(d => d.device_id === deviceId);
            const deviceName = device?.name || deviceId;
            showToast(`${deviceName}: ${statusData.food_level}% de ração`, 'success');
        }
    });

    ws.on('feeding', (data) => {
        const d = data.data || data;
        showToast(`Alimentação: ${d.pet_name} - ${d.amount}g`, 'success');
        loadHistory();
        loadTodayHistory();
    });

    // Alimentação executada pelo próprio ESP32 (manual/agendada)
    ws.on('feeding_complete', (data) => {
        const d = data.data || data;
        showToast(`Alimentação concluída: ${d.pet_name} - ${d.amount}g`, 'success');
        loadHistory();
        loadTodayHistory();
    });

    ws.on('alert', (data) => {
        console.log('Alert:', data);
        showToast(data.data.message, 'warning');
    });

    ws.on('food_alert', (data) => {
        console.log('Food alert:', data);
        const alertData = data.data || data;
        const alertType = alertData.alert_type === 'critical' ? 'error' : 'warning';
        showToast(alertData.message, alertType, 10000);  // 10 segundos para alertas importantes

        // Atualiza a UI do nível de comida
        if (alertData.device_id && alertData.food_level !== undefined) {
            state.deviceStatus[alertData.device_id] = {
                ...state.deviceStatus[alertData.device_id],
                food_level: alertData.food_level,
                lastSeen: alertData.timestamp || new Date().toISOString()
            };
            renderFoodLevels();
        }
    });

    ws.on('disconnected', () => {
        updateConnectionStatus();
    });
}

function updateDeviceStatus(deviceId, status) {
    const isOnline = status.online !== false;
    const device = state.devices.find(d => d.device_id === deviceId);
    if (device) {
        device.online = isOnline;
        device.is_online = isOnline;
        device.status = isOnline ? 'online' : 'offline';
        device.last_seen = status.last_seen || status.timestamp || new Date().toISOString();
        device.last_seen_ago = 'agora';
        if (status.food_level !== undefined && status.food_level !== null) {
            device.food_level = status.food_level;
        }
        if (status.distance_cm !== undefined && status.distance_cm !== null) {
            device.distance_cm = status.distance_cm;
        }
        renderDevicesList();
    }

    // Update food level status
    if (status.food_level !== undefined) {
        const prev = state.deviceStatus[deviceId] || {};
        state.deviceStatus[deviceId] = {
            food_level: status.food_level,
            distance_cm: status.distance_cm ?? prev.distance_cm ?? null,
            lastSeen: new Date().toISOString()
        };
        renderFoodLevels();
        checkLowFoodAlert();

        // Se o modal de calibração do sensor estiver aberto para este dispositivo, atualiza ao vivo
        const sensorModal = document.getElementById('sensorModal');
        const openSensorDevId = parseInt(document.getElementById('sensorDeviceId')?.value);
        if (sensorModal?.classList.contains('active') && device && device.id === openSensorDevId) {
            refreshSensorLiveReading(device);
            updateSensorPreview();
        }
    }
}

// ===================================
// RENDERING
// ===================================

// Estima o consumo diário (g/dia) de um dispositivo a partir dos horários ativos
// ou da soma das metas diárias dos pets vinculados.
function estimateDeviceDailyGrams(device) {
    const devSchedules = (state.schedules || []).filter(
        s => (s.device_id === device.id || s.device_id === device.device_id) && (s.active === 1 || s.active === true)
    );
    if (devSchedules.length > 0) {
        let weeklyGrams = 0;
        for (const s of devSchedules) {
            const dayFlags = [s.monday, s.tuesday, s.wednesday, s.thursday, s.friday, s.saturday, s.sunday];
            const activeDays = dayFlags.filter(Boolean).length;
            const daysCount = activeDays > 0 ? activeDays : 7;
            weeklyGrams += Number(s.amount || 0) * daysCount;
        }
        return Math.round(weeklyGrams / 7);
    }

    const devPets = (state.pets || []).filter(p => p.device_id === device.id || p.device_id === device.device_id);
    return Math.round(devPets.reduce((sum, p) => sum + Number(p.daily_amount || p.daily_goal || 0), 0));
}

// Render food levels for all devices
function renderFoodLevels() {
    const container = document.getElementById('foodLevelContainer');
    if (!container) return;

    if (!state.devices || state.devices.length === 0) {
        container.innerHTML = `
            <div class="no-devices-msg">
                <i class="fas fa-microchip"></i>
                <p>Nenhum dispositivo vinculado.</p>
                <p><small>Configure seu ESP32 na aba Dispositivos.</small></p>
            </div>
        `;
        return;
    }

    const DEFAULT_TANK_CAPACITY_G = 1500; // capacidade típica de referência (1,5 kg)

    container.innerHTML = state.devices.map(device => {
        const status = state.deviceStatus[device.device_id] || {};
        const isOnline = device.status === 'online' || device.is_online || device.online;
        // Nível vem do dispositivo: coagido para 0-100 antes de entrar no
        // atributo style (era interpolado cru em width: ${level}%).
        const level = safeNumber(status.food_level, 0, 100);
        const distCm = safeNumber(status.distance_cm ?? device.distance_cm, 0, 400);
        const levelClass = level === null ? '' : level > 50 ? 'level-high' : level > 20 ? 'level-medium' : 'level-low';
        const levelText = level !== null ? `${level}%` : 'Aguardando...';
        const distText = distCm !== null ? ` (${distCm.toLocaleString('pt-BR', { maximumFractionDigits: 1 })} cm)` : '';
        const lastSeen = status.lastSeen ? formatTimeAgo(status.lastSeen) : 'Nunca';

        const tankCapacityG = safeNumber(device.tank_capacity_grams, 200, 10000) || DEFAULT_TANK_CAPACITY_G;
        const dailyGrams = estimateDeviceDailyGrams(device);
        let autonomyHtml = '';
        if (dailyGrams > 0 && level !== null) {
            const estRemainingG = Math.round((level / 100) * tankCapacityG);
            const estDays = estRemainingG / dailyGrams;
            const daysText = estDays < 1 ? 'menos de 1 dia' : `~${Math.round(estDays)} ${Math.round(estDays) === 1 ? 'dia' : 'dias'}`;
            const warnClass = estDays < 2 ? 'autonomy-low' : 'autonomy-ok';
            autonomyHtml = `
                <div class="food-autonomy ${warnClass}" title="Estimativa com base no reservatório calibrado (${tankCapacityG}g) e rotina de ${dailyGrams}g/dia">
                    <i class="fas fa-hourglass-half"></i>
                    <span>Rotina: <strong>${dailyGrams}g/dia</strong> · Restam ~<strong>${estRemainingG}g</strong> (<strong>${daysText}</strong>)</span>
                </div>
            `;
        } else if (dailyGrams > 0) {
            autonomyHtml = `
                <div class="food-autonomy autonomy-ok">
                    <i class="fas fa-calendar-day"></i>
                    <span>Consumo programado: <strong>${dailyGrams}g/dia</strong></span>
                </div>
            `;
        }

        return `
            <div class="food-level-item">
                <div class="food-level-header">
                    <div class="device-name">
                        <i class="fas fa-microchip" style="color: ${isOnline ? '#28a745' : '#dc3545'}"></i>
                        ${esc(device.name || device.device_id)}
                    </div>
                    <div class="food-level-actions">
                        <div class="level-value" style="color: ${level === null ? '#999' : level > 50 ? '#28a745' : level > 20 ? '#fd7e14' : '#dc3545'}">
                            ${levelText}${esc(distText)}
                        </div>
                        <button type="button" class="btn btn-sm btn-secondary" data-action="calibrate-sensor" data-id="${device.id}" title="Calibrar sensor de nível (cm cheio/vazio)">
                            <i class="fas fa-ruler-vertical"></i>
                        </button>
                    </div>
                </div>
                <div class="food-level-bar">
                    <div class="food-level-fill ${levelClass}" style="width: ${level !== null ? level : 0}%">
                        ${level !== null && level > 15 ? `<span class="food-level-text">${level}%</span>` : ''}
                    </div>
                </div>
                ${autonomyHtml}
                <div class="food-level-info">
                    <span><i class="fas fa-clock"></i> Atualizado: ${lastSeen}</span>
                    <span><i class="fas fa-wifi"></i> ${isOnline ? 'Online' : 'Offline'}</span>
                </div>
            </div>
        `;
    }).join('');
}

// Refresh food levels by requesting from server
async function refreshFoodLevels() {
    // Envia comando para cada dispositivo online ler o sensor
    let commandsSent = 0;
    for (const device of state.devices) {
        if (device.status === 'online' || device.is_online) {
            try {
                await api.request('POST', `/devices/${device.device_id}/check-level`);
                commandsSent++;
            } catch (error) {
                console.log('Erro ao enviar comando para', device.device_id);
            }
        }
    }

    if (commandsSent > 0) {
        // Apenas mostra mensagem - WebSocket vai atualizar automaticamente quando ESP32 responder
        showToast(`Comando enviado! Aguardando ESP32 responder... (até 5s)`, 'info');
    } else {
        showToast('Nenhum dispositivo online', 'warning');
    }
}

// Check for low food alert
function checkLowFoodAlert() {
    const alertEl = document.getElementById('lowFoodAlert');
    const msgEl = document.getElementById('lowFoodMessage');
    if (!alertEl || !msgEl) return;

    const lowDevices = [];
    for (const device of state.devices) {
        const status = state.deviceStatus[device.device_id];
        if (status && status.food_level !== undefined && status.food_level < 20) {
            lowDevices.push(device.name || device.device_id);
        }
    }

    if (lowDevices.length > 0) {
        msgEl.textContent = `Nível de ração baixo em: ${lowDevices.join(', ')}! Reponha a ração.`;
        alertEl.style.display = 'flex';
    } else {
        alertEl.style.display = 'none';
    }
}

// Format time ago
function formatTimeAgo(dateString) {
    const date = new Date(dateString);
    const now = new Date();
    const diff = Math.floor((now - date) / 1000);

    if (diff < 60) return 'Agora mesmo';
    if (diff < 3600) return `${Math.floor(diff / 60)} min atrás`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h atrás`;
    return date.toLocaleDateString('pt-BR');
}

function parseSafeDate(ts) {
    if (!ts) return null;
    let date = new Date(ts);
    if (isNaN(date.getTime()) && typeof ts === 'string') {
        date = new Date(ts.replace(' ', 'T'));
    }
    if (isNaN(date.getTime()) && typeof ts === 'string') {
        const parts = ts.match(/(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2}):(\d{2})/);
        if (parts) {
            date = new Date(parts[1], parts[2] - 1, parts[3], parts[4], parts[5], parts[6]);
        }
    }
    return isNaN(date.getTime()) ? null : date;
}

function getPetTodayStats(petId) {
    const now = new Date();
    const source = (state.todayHistory && state.todayHistory.length > 0) ? state.todayHistory : (state.history || []);
    let gramsToday = 0;
    let feedCountToday = 0;

    source.forEach(item => {
        if (Number(item.pet_id) !== Number(petId)) return;
        const d = parseSafeDate(item.timestamp);
        if (!d) return;
        if (
            d.getFullYear() === now.getFullYear() &&
            d.getMonth() === now.getMonth() &&
            d.getDate() === now.getDate()
        ) {
            gramsToday += Number(item.amount) || 0;
            feedCountToday++;
        }
    });

    return { gramsToday: Math.round(gramsToday), feedCountToday };
}

function getNextScheduleForPet(petId) {
    const petSchedules = (state.schedules || []).filter(s => Number(s.pet_id) === Number(petId) && s.active);
    if (petSchedules.length === 0) return null;

    const dayProps = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    const dayLabels = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
    const now = new Date();
    const currentDay = now.getDay();
    const currentMins = now.getHours() * 60 + now.getMinutes();

    let best = null;

    for (let offset = 0; offset < 7; offset++) {
        const checkDay = (currentDay + offset) % 7;
        const prop = dayProps[checkDay];

        for (const s of petSchedules) {
            if (!s[prop]) continue;
            const schedMins = Number(s.hour) * 60 + Number(s.minute);
            if (offset === 0 && schedMins <= currentMins) continue;

            const deltaMins = offset === 0
                ? (schedMins - currentMins)
                : ((24 * 60 - currentMins) + (offset - 1) * 24 * 60 + schedMins);

            if (!best || deltaMins < best.deltaMins) {
                const timeStr = `${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`;
                const dayStr = offset === 0 ? 'Hoje' : offset === 1 ? 'Amanhã' : dayLabels[checkDay];
                const device = state.devices.find(d => d.id === s.device_id);
                const doseSize = getDoseSizeFromAmount(s.amount, device);
                const doseName = DOSE_CONFIG[doseSize]?.name || 'Média';
                best = {
                    deltaMins,
                    label: `${dayStr} às ${timeStr} (${doseName}, ${s.amount}g)`,
                };
            }
        }
        if (best && offset === 0) break;
    }

    return best;
}

function renderPetCards() {
    const container = document.getElementById('petCards');
    if (!container) return;

    if (!state.pets || state.pets.length === 0) {
        container.innerHTML = `
            <div class="card">
                <p style="text-align: center; color: #666;">
                    <i class="fas fa-info-circle"></i>
                    Nenhum pet cadastrado.
                    <a href="#" onclick="switchTab('pets'); return false;">Adicione seu primeiro pet!</a>
                </p>
            </div>
        `;
        return;
    }

    container.innerHTML = state.pets.map(pet => {
        const goal = Math.max(1, Number(pet.daily_amount) || 100);
        const { gramsToday, feedCountToday } = getPetTodayStats(pet.id);
        const pct = Math.round((gramsToday / goal) * 100);
        const clampedPct = Math.min(100, pct);
        const overGoal = gramsToday > goal;
        const nextMeal = getNextScheduleForPet(pet.id);
        const countLabel = feedCountToday === 1 ? '1 refeição' : `${feedCountToday} refeições`;

        return `
        <div class="pet-card">
            <div class="pet-card-header">
                <div class="pet-avatar">${getPetEmoji(pet.type)}</div>
                <div>
                    <h3>${esc(pet.name)}</h3>
                    <p class="pet-type">${esc(getPetTypeLabel(pet.type))} • ${esc(pet.device_name || 'N/A')}</p>
                </div>
            </div>
            <div class="pet-daily-progress">
                <div class="pet-daily-header">
                    <span>Hoje: <strong>${gramsToday}g</strong> / ${goal}g (${pct}%)</span>
                    <span>${countLabel}</span>
                </div>
                <progress class="pet-progress-bar ${overGoal ? 'over-goal' : ''}" max="100" value="${clampedPct}" aria-label="Consumo diário de ${esc(pet.name)}">${pct}%</progress>
            </div>
            <div class="pet-next-meal">
                <i class="fas fa-clock"></i>
                <span>${nextMeal ? `Próxima: <strong>${esc(nextMeal.label)}</strong>` : 'Sem horários ativos'}</span>
            </div>
            <div class="pet-card-footer">
                <button class="btn btn-sm btn-primary" onclick="showFeedNowModal(${pet.id})">
                    <i class="fas fa-utensils"></i> Alimentar
                </button>
            </div>
        </div>
    `;
    }).join('');
}

function renderPetsList() {
    const container = document.getElementById('petsList');

    if (!state.pets || state.pets.length === 0) {
        container.innerHTML = `
            <div class="card">
                <p style="text-align: center; color: #666;">Nenhum pet cadastrado.</p>
            </div>
        `;
        return;
    }

    container.innerHTML = state.pets.map(pet => `
        <div class="card">
            <div style="display: flex; justify-content: space-between; align-items: center;">
                <div style="display: flex; gap: 15px; align-items: center;">
                    <div class="pet-avatar" style="font-size: 32px;">${getPetEmoji(pet.type)}</div>
                    <div>
                        <h3 style="margin: 0;">${esc(pet.name)}</h3>
                        <p style="margin: 5px 0; color: #666;">
                            ${esc(getPetTypeLabel(pet.type))} • ${esc(pet.device_name)} • Compartimento ${esc(pet.compartment)}
                        </p>
                        <p style="margin: 5px 0; color: #666;">
                            Quantidade diária: ${pet.daily_amount || 0}g
                        </p>
                    </div>
                </div>
                <div style="display: flex; gap: 10px;">
                    <button class="btn btn-sm btn-secondary" onclick="editPet(${pet.id})">
                        <i class="fas fa-edit"></i>
                    </button>
                    <button class="btn btn-sm btn-danger" data-action="delete-pet" data-id="${pet.id}">
                        <i class="fas fa-trash"></i>
                    </button>
                </div>
            </div>
        </div>
    `).join('');
}

function renderSchedulesList() {
    const container = document.getElementById('schedulesList');

    if (!state.schedules || state.schedules.length === 0) {
        container.innerHTML = `
            <div class="card">
                <p style="text-align: center; color: #666;">Nenhum horário programado.</p>
            </div>
        `;
        return;
    }

    // Ordena por horário (hora * 60 + minuto)
    const sortedSchedules = [...state.schedules].sort((a, b) => {
        const timeA = parseInt(a.hour) * 60 + parseInt(a.minute);
        const timeB = parseInt(b.hour) * 60 + parseInt(b.minute);
        return timeA - timeB;
    });

    const anyActive = sortedSchedules.some(s => s.active);

    // Barra de ações em massa
    const massActionsBar = `
        <div class="card" style="background: #f8f9fa; margin-bottom: 15px;">
            <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px;">
                <label style="display: flex; align-items: center; gap: 8px; cursor: pointer; margin: 0;">
                    <input type="checkbox" id="selectAllSchedules" onchange="toggleSelectAllSchedules(this.checked)">
                    <span>Selecionar todos (${sortedSchedules.length})</span>
                </label>
                <div style="display: flex; gap: 8px; flex-wrap: wrap;">
                    <button class="btn btn-sm btn-secondary" onclick="scaleAllSchedules(0.9)" title="Reduzir todas as porções programadas em 10%">
                        <i class="fas fa-minus"></i> Dieta -10%
                    </button>
                    <button class="btn btn-sm btn-secondary" onclick="scaleAllSchedules(1.1)" title="Aumentar todas as porções programadas em 10%">
                        <i class="fas fa-plus"></i> Dieta +10%
                    </button>
                    <button class="btn btn-sm btn-secondary" onclick="toggleAllSchedulesActive(${!anyActive})" title="${anyActive ? 'Pausar todos os horários (ex.: viagem)' : 'Reativar todos os horários'}">
                        <i class="fas fa-${anyActive ? 'pause' : 'play'}"></i> ${anyActive ? 'Pausar todos' : 'Ativar todos'}
                    </button>
                    <button class="btn btn-sm btn-danger" onclick="deleteSelectedSchedules()" id="deleteSelectedBtn" disabled>
                        <i class="fas fa-trash"></i> Apagar selecionados (<span id="selectedCount">0</span>)
                    </button>
                </div>
            </div>
        </div>
    `;

    const scheduleCards = sortedSchedules.map(schedule => {
        const weekdays = [];
        if (schedule.monday) weekdays.push('Seg');
        if (schedule.tuesday) weekdays.push('Ter');
        if (schedule.wednesday) weekdays.push('Qua');
        if (schedule.thursday) weekdays.push('Qui');
        if (schedule.friday) weekdays.push('Sex');
        if (schedule.saturday) weekdays.push('Sáb');
        if (schedule.sunday) weekdays.push('Dom');

        // Determinar tamanho da dose usando o peso calibrado do dispositivo
        const schedDevice = state.devices.find(d => d.id === schedule.device_id);
        const doseSize = getDoseSizeFromAmount(schedule.amount, schedDevice);
        const doseLabel = doseSize === 'small' ? 'Pequena' : doseSize === 'large' ? 'Grande' : 'Média';
        const doseIcon = doseSize === 'small' ? '🥄' : doseSize === 'large' ? '🍽️' : '🥣';

        return `
            <div class="card">
                <div style="display: flex; justify-content: space-between; align-items: center;">
                    <div style="display: flex; align-items: center; gap: 12px;">
                        <input type="checkbox" class="schedule-checkbox" data-id="${schedule.id}" onchange="updateSelectedCount()">
                        <div>
                            <h3 style="margin: 0;">
                                ${String(schedule.hour).padStart(2, '0')}:${String(schedule.minute).padStart(2, '0')}
                                <span class="badge badge-${schedule.active ? 'success' : 'secondary'}">
                                    ${schedule.active ? 'Ativo' : 'Inativo'}
                                </span>
                            </h3>
                            <p style="margin: 5px 0; color: #666;">
                                ${esc(schedule.pet_name)} • ${doseIcon} ${doseLabel} (${esc(schedule.amount)}g) • ${weekdays.join(', ')}
                            </p>
                        </div>
                    </div>
                    <div style="display: flex; gap: 10px;">
                        <button class="btn btn-sm btn-primary" onclick="editSchedule(${schedule.id})" title="Editar">
                            <i class="fas fa-edit"></i>
                        </button>
                        <button class="btn btn-sm btn-secondary" onclick="toggleSchedule(${schedule.id}, ${!schedule.active})" title="${schedule.active ? 'Pausar' : 'Ativar'}">
                            <i class="fas fa-${schedule.active ? 'pause' : 'play'}"></i>
                        </button>
                        <button class="btn btn-sm btn-danger" onclick="deleteSchedule(${schedule.id})" title="Excluir">
                            <i class="fas fa-trash"></i>
                        </button>
                    </div>
                </div>
            </div>
        `;
    }).join('');

    container.innerHTML = massActionsBar + scheduleCards;
}

// Selecionar/desselecionar todos os horários
function toggleSelectAllSchedules(checked) {
    const checkboxes = document.querySelectorAll('.schedule-checkbox');
    checkboxes.forEach(cb => cb.checked = checked);
    updateSelectedCount();
}

// Atualizar contador de selecionados
function updateSelectedCount() {
    const checkboxes = document.querySelectorAll('.schedule-checkbox:checked');
    const count = checkboxes.length;
    const countSpan = document.getElementById('selectedCount');
    const deleteBtn = document.getElementById('deleteSelectedBtn');
    const selectAllCheckbox = document.getElementById('selectAllSchedules');
    const totalCheckboxes = document.querySelectorAll('.schedule-checkbox').length;

    if (countSpan) countSpan.textContent = count;
    if (deleteBtn) deleteBtn.disabled = count === 0;
    if (selectAllCheckbox) selectAllCheckbox.checked = count === totalCheckboxes && totalCheckboxes > 0;
}

// Apagar horários selecionados
async function deleteSelectedSchedules() {
    const checkboxes = document.querySelectorAll('.schedule-checkbox:checked');
    const ids = Array.from(checkboxes).map(cb => cb.dataset.id);

    if (ids.length === 0) return;

    if (!confirm(`Tem certeza que deseja apagar ${ids.length} horário(s)?`)) return;

    showToast(`Apagando ${ids.length} horários...`, 'info');

    let deleted = 0;
    let errors = 0;

    for (const id of ids) {
        try {
            await api.deleteSchedule(id);
            deleted++;
        } catch (error) {
            console.error(`Erro ao apagar horário ${id}:`, error);
            errors++;
        }
    }

    if (errors > 0) {
        showToast(`${deleted} apagados, ${errors} erros`, 'warning');
    } else {
        showToast(`${deleted} horários apagados!`, 'success');
    }

    await loadSchedules();
}

function renderHistoryList() {
    const container = document.getElementById('historyList');

    if (!state.history || state.history.length === 0) {
        container.innerHTML = `
            <div class="card">
                <p style="text-align: center; color: #666;">Nenhum registro encontrado.</p>
            </div>
        `;
        return;
    }

    container.innerHTML = state.history.map(item => {
        // Trata timestamp - pode vir em diferentes formatos
        let dateStr = 'Data desconhecida';
        if (item.timestamp) {
            let date = new Date(item.timestamp);

            // Se falhou, tenta substituir espaço por T (formato ISO)
            if (isNaN(date.getTime()) && typeof item.timestamp === 'string') {
                date = new Date(item.timestamp.replace(' ', 'T'));
            }

            // Se ainda falhou, tenta parsear manualmente
            if (isNaN(date.getTime()) && typeof item.timestamp === 'string') {
                const parts = item.timestamp.match(/(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2}):(\d{2})/);
                if (parts) {
                    date = new Date(parts[1], parts[2]-1, parts[3], parts[4], parts[5], parts[6]);
                }
            }

            if (!isNaN(date.getTime())) {
                dateStr = `${date.toLocaleDateString('pt-BR')} às ${date.toLocaleTimeString('pt-BR')}`;
            } else {
                console.warn('Timestamp inválido:', item.timestamp, 'Item completo:', item);
            }
        } else {
            console.warn('Item sem timestamp:', item);
        }
        const statusIcon = item.status === 'success' ? 'check-circle' : 'exclamation-circle';
        const statusColor = item.status === 'success' ? '#48bb78' : '#f56565';

        return `
            <div class="card">
                <div style="display: flex; justify-content: space-between; align-items: center;">
                    <div>
                        <h4 style="margin: 0;">
                            <i class="fas fa-${statusIcon}" style="color: ${statusColor};"></i>
                            ${esc(item.pet_name || 'Pet não identificado')}
                        </h4>
                        <p style="margin: 5px 0; color: #666;">
                            ${esc(dateStr)}
                        </p>
                        <p style="margin: 5px 0; color: #666;">
                            ${esc(item.amount)}g • ${esc(getTriggerLabel(item.trigger))}
                        </p>
                    </div>
                </div>
            </div>
        `;
    }).join('');
}

function renderDevicesList() {
    const container = document.getElementById('devicesList');

    if (!state.devices || state.devices.length === 0) {
        container.innerHTML = `
            <div class="card">
                <p style="text-align: center; color: #666;">Nenhum dispositivo vinculado.</p>
            </div>
        `;
        return;
    }

    container.innerHTML = state.devices.map(device => {
        const isOnline = device.is_online || device.online;
        const statusClass = isOnline ? 'success' : 'danger';
        const statusText = isOnline ? 'Online' : 'Offline';
        const statusIcon = isOnline ? 'fa-circle' : 'fa-exclamation-circle';
        const powerSaveEnabled = device.power_save === 1 || device.power_save === true;
        const portionTurnsText = formatTurnsPtBR(getDevicePortionTurns(device));
        const portionGrams = getDevicePortionGrams(device);
        const motorReverse = device.motor_reverse === true || device.motor_reverse === 1;
        const motorDelayUs = getDeviceMotorDelayUs(device);
        const sensorFull = device.sensor_dist_full ?? 3;
        const sensorEmpty = device.sensor_dist_empty ?? 30;
        const motorTags = [];
        if (motorReverse) motorTags.push('<span class="device-tag">Reverso</span>');
        if (motorDelayUs >= 2200) motorTags.push('<span class="device-tag">Mais torque</span>');
        else if (motorDelayUs >= 1500) motorTags.push('<span class="device-tag">Equilibrado</span>');

        return `
        <div class="card device-card ${!isOnline ? 'device-offline' : ''}">
            <div class="device-card-layout">
                <div>
                    <h3 style="margin: 0; display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
                        ${esc(device.name)}
                        <span class="device-status device-status-${statusClass}">
                            <i class="fas ${statusIcon}"></i> ${statusText}
                        </span>
                    </h3>
                    <p style="margin: 5px 0; color: #666;">
                        ID: ${esc(device.device_id)}
                        ${device.food_level !== undefined ? ` • Ração: ${esc(safeNumber(device.food_level, 0, 100) ?? '?')}%` : ''}
                        • 1 porção: <strong>${esc(portionTurnsText)}</strong> (~${portionGrams}g)${motorTags.join('')}
                        • Sensor: ${esc(sensorFull)}–${esc(sensorEmpty)} cm
                    </p>
                    <p style="margin: 5px 0; color: ${isOnline ? '#666' : '#dc3545'}; font-size: 12px;">
                        ${device.last_seen_ago ? `Visto ${esc(device.last_seen_ago)}` : (device.last_seen ? `Visto: ${esc(new Date(device.last_seen).toLocaleString('pt-BR'))}` : 'Nunca conectado')}
                        ${device.ip_address ? ` • IP: ${esc(device.ip_address)}` : ''}
                    </p>
                    ${!isOnline ? '<p style="margin: 5px 0; color: #dc3545; font-size: 12px;"><i class="fas fa-exclamation-triangle"></i> Dispositivo pode estar desligado ou sem conexão</p>' : ''}
                </div>
                <div class="device-card-actions">
                    <label class="power-save-toggle" title="Modo Economia: ESP32 entra em Deep Sleep entre alimentações">
                        <input type="checkbox" ${powerSaveEnabled ? 'checked' : ''} onchange="togglePowerSave(${device.id}, this.checked)">
                        <span class="toggle-slider"></span>
                        <span class="toggle-label"><i class="fas fa-leaf"></i> Economia</span>
                    </label>
                    <button class="btn btn-sm btn-outline" data-action="adjust-portion" data-id="${device.id}" title="Ajustar porção, torque, sentido e destravar motor">
                        <i class="fas fa-sliders-h"></i> Motor &amp; Porção
                    </button>
                    <button class="btn btn-sm btn-outline" data-action="calibrate-sensor" data-id="${device.id}" title="Calibrar sensor de nível HC-SR04 (cm cheio e vazio)">
                        <i class="fas fa-ruler-vertical"></i> Sensor
                    </button>
                    <button class="btn btn-sm btn-primary" data-action="edit-device" data-id="${device.id}">
                        <i class="fas fa-edit"></i> Editar
                    </button>
                    <button class="btn btn-sm btn-secondary" onclick="restartDevice(${device.id})" ${!isOnline ? 'disabled title="Dispositivo offline"' : ''}>
                        <i class="fas fa-sync"></i> Reiniciar
                    </button>
                    <button class="btn btn-sm btn-danger" data-action="unlink-device" data-id="${device.id}">
                        <i class="fas fa-unlink"></i> Desvincular
                    </button>
                </div>
            </div>
        </div>
    `}).join('');
}

// ===================================
// ACTIONS
// ===================================

async function feedPet(petId, deviceId) {
    const pet = state.pets.find(p => p.id === petId);
    if (!pet) return;

    const amount = pet.daily_amount || 50;

    if (!confirm(`Alimentar ${pet.name} com ${amount}g agora?`)) return;

    try {
        const result = await api.feedNow(deviceId, petId, amount);
        if (result.success) {
            showToast(`Comando enviado: ${pet.name} será alimentado`, 'success');
            setTimeout(loadHistory, 2000);
        } else {
            showToast(result.message || 'Erro ao enviar comando', 'error');
        }
    } catch (error) {
        console.error('Feed error:', error);
        showToast(error.message || 'Erro ao alimentar', 'error');
    }
}

// Calibração do motor 28BYJ-48 em half-step: 4096 passos = 1 volta completa (360°)
const MOTOR_STEPS_PER_REV = 4096;
const DEFAULT_PORTION_STEPS = 6144; // 1,5 voltas (padrão do firmware)
const DEFAULT_PORTION_GRAMS = 50;
const MIN_PORTION_GRAMS = 5;
const MAX_PORTION_GRAMS = 500;
const MIN_PORTION_TURNS = 0.25;
const MAX_PORTION_TURNS = 5.0;
const PORTION_TURNS_STEP = 0.25;
const DEFAULT_MOTOR_DELAY_US = 1200; // delayMicroseconds(1200) no firmware

// Mapeamento de tamanho de dose para multiplicador da porção base
const DOSE_CONFIG = {
    small: { grams: 50, multiplier: 1, name: 'Pequena' },
    medium: { grams: 100, multiplier: 2, name: 'Média' },
    large: { grams: 150, multiplier: 3, name: 'Grande' }
};

function getDevicePortionSteps(device) {
    const raw = Number(device?.portion_steps);
    if (!Number.isFinite(raw) || raw < MOTOR_STEPS_PER_REV * MIN_PORTION_TURNS) {
        return DEFAULT_PORTION_STEPS;
    }
    return Math.min(MOTOR_STEPS_PER_REV * MAX_PORTION_TURNS, Math.round(raw));
}

function getDevicePortionGrams(device) {
    const raw = Number(device?.portion_grams);
    if (!Number.isFinite(raw) || raw < MIN_PORTION_GRAMS) return DEFAULT_PORTION_GRAMS;
    return Math.min(MAX_PORTION_GRAMS, Math.round(raw));
}

function getDeviceMotorDelayUs(device) {
    const raw = Number(device?.motor_step_delay_us);
    if (!Number.isFinite(raw) || raw < 900) return DEFAULT_MOTOR_DELAY_US;
    return Math.min(4000, Math.round(raw));
}

function getDevicePortionTurns(device) {
    return Number((getDevicePortionSteps(device) / MOTOR_STEPS_PER_REV).toFixed(2));
}

function formatTurnsPtBR(turns) {
    const rounded = Number(Number(turns).toFixed(2));
    const numStr = rounded.toLocaleString('pt-BR', { maximumFractionDigits: 2 });
    const unit = rounded <= 1 ? 'volta' : 'voltas';
    return `${numStr} ${unit}`;
}

function formatMotorSeconds(steps, delayUs = DEFAULT_MOTOR_DELAY_US) {
    const safeDelayUs = Number.isFinite(Number(delayUs)) && Number(delayUs) >= 900 ? Number(delayUs) : DEFAULT_MOTOR_DELAY_US;
    const secs = Math.max(1, Math.round((steps * safeDelayUs) / 1000000));
    return `~${secs}s`;
}

function updateModalDosePreviews(modalId, device) {
    const modal = document.getElementById(modalId);
    if (!modal) return;
    const baseTurns = getDevicePortionTurns(device);
    const baseGrams = getDevicePortionGrams(device);
    const tiers = [
        ['small', 1, '1 porção'],
        ['medium', 2, '2 porções'],
        ['large', 3, '3 porções'],
    ];
    tiers.forEach(([key, mult, label]) => {
        const turnsEl = modal.querySelector(`[data-dose-preview="${key}"]`);
        if (turnsEl) turnsEl.textContent = formatTurnsPtBR(baseTurns * mult);
        const gramsEl = modal.querySelector(`[data-dose-grams="${key}"]`);
        if (gramsEl) gramsEl.textContent = `${label} (~${baseGrams * mult}g)`;
    });

    if (modalId === 'addScheduleModal') {
        modal.querySelectorAll('.schedule-dose-select').forEach(select => {
            const current = select.value;
            select.innerHTML = buildScheduleDoseOptionsHtml(baseGrams);
            select.value = current;
        });
    }
}

function buildScheduleDoseOptionsHtml(baseGrams = DEFAULT_PORTION_GRAMS) {
    return `
        <option value="">Usar global</option>
        <option value="small">🥄 Pequena (${baseGrams}g)</option>
        <option value="medium">🥣 Média (${baseGrams * 2}g)</option>
        <option value="large">🍽️ Grande (${baseGrams * 3}g)</option>
    `;
}

// Converter gramas para tamanho de dose usando o peso calibrado do dispositivo
function getDoseSizeFromAmount(amount, device = null) {
    const g = getDevicePortionGrams(device);
    const a = Number(amount);
    if (!Number.isFinite(a) || a <= g * 1.5) return 'small';
    if (a <= g * 2.5) return 'medium';
    return 'large';
}

// Update pet info when selecting pet in Feed modal
function updateFeedPetInfo() {
    const petId = parseInt(document.getElementById('feedPetSelect').value);
    const infoBox = document.getElementById('feedPetInfo');

    if (!petId) {
        infoBox.style.display = 'none';
        updateModalDosePreviews('feedNowModal', null);
        return;
    }

    const pet = state.pets.find(p => p.id === petId);
    if (pet) {
        const device = state.devices.find(d => d.id === pet.device_id);
        document.getElementById('feedPetDevice').textContent = device ? device.name : 'N/A';
        document.getElementById('feedPetCompartment').textContent = pet.compartment || '1';
        infoBox.style.display = 'block';
        updateModalDosePreviews('feedNowModal', device);
    }
}

// Update pet info when selecting pet in Schedule modal
function updateSchedulePetInfo() {
    const petId = parseInt(document.getElementById('schedulePetSelect').value);
    const infoBox = document.getElementById('schedulePetInfo');

    if (!petId) {
        infoBox.style.display = 'none';
        updateModalDosePreviews('addScheduleModal', null);
        return;
    }

    const pet = state.pets.find(p => p.id === petId);
    if (pet) {
        const device = state.devices.find(d => d.id === pet.device_id);
        document.getElementById('schedulePetDevice').textContent = device ? device.name : 'N/A';
        document.getElementById('schedulePetCompartment').textContent = pet.compartment || '1';
        infoBox.style.display = 'block';
        updateModalDosePreviews('addScheduleModal', device);
    }
}

async function feedNow() {
    const petId = parseInt(document.getElementById('feedPetSelect').value);
    const doseSize = document.querySelector('input[name="feedDose"]:checked')?.value || 'medium';

    if (!petId) {
        showToast('Selecione um pet', 'error');
        return;
    }

    const pet = state.pets.find(p => p.id === petId);
    if (!pet) {
        showToast('Pet não encontrado', 'error');
        return;
    }

    const dose = DOSE_CONFIG[doseSize] || DOSE_CONFIG.medium;
    const device = state.devices.find(d => d.id === pet.device_id);
    const amountGrams = getDevicePortionGrams(device) * dose.multiplier;
    const deviceId = pet.device_id;

    try {
        const result = await api.feedNow(deviceId, petId, amountGrams);
        if (result.success) {
            showToast(`${pet.name}: Dose ${dose.name} (~${amountGrams}g) enviada!`, 'success');
            closeAllModals();
            setTimeout(() => {
                loadHistory();
                loadTodayHistory();
            }, 1500);
        } else {
            showToast(result.message || 'Erro ao enviar comando', 'error');
        }
    } catch (error) {
        console.error('Feed error:', error);
        showToast(error.message || 'Erro ao alimentar', 'error');
    }
}

async function addPet() {
    const deviceId = parseInt(document.getElementById('petDeviceSelect').value);
    const name = document.getElementById('petName').value;
    const type = document.getElementById('petType').value;
    const compartment = parseInt(document.getElementById('petCompartment').value);
    const dailyAmount = parseInt(document.getElementById('petDailyAmount').value) || 100;

    if (!deviceId || !name || !type || !compartment) {
        showToast('Preencha todos os campos obrigatórios', 'error');
        return;
    }

    try {
        const result = await api.createPet({
            deviceId,
            name,
            type,
            compartment,
            dailyAmount,
        });

        if (result.success) {
            showToast('Pet adicionado com sucesso!', 'success');
            closeAllModals();
            await loadPets();
        } else {
            showToast(result.message || 'Erro ao adicionar pet', 'error');
        }
    } catch (error) {
        console.error('Add pet error:', error);
        showToast(error.message || 'Erro ao adicionar pet', 'error');
    }
}

async function deletePet(petId, petName) {
    if (!confirm(`Deseja realmente remover ${petName}?`)) return;

    try {
        const result = await api.deletePet(petId);
        if (result.success) {
            showToast('Pet removido', 'success');
            await loadPets();
        } else {
            showToast(result.message || 'Erro ao remover pet', 'error');
        }
    } catch (error) {
        console.error('Delete pet error:', error);
        showToast(error.message || 'Erro ao remover pet', 'error');
    }
}

function editPet(petId) {
    const pet = state.pets.find(p => p.id === petId);
    if (!pet) {
        showToast('Pet não encontrado', 'error');
        return;
    }

    document.getElementById('editPetId').value = petId;
    document.getElementById('editPetName').value = pet.name || '';
    document.getElementById('editPetType').value = pet.type || 'dog';
    document.getElementById('editPetCompartment').value = pet.compartment || 1;
    document.getElementById('editPetDailyAmount').value = pet.daily_amount || 100;

    showModal('editPetModal');
}

async function saveEditPet() {
    const petId = document.getElementById('editPetId').value;
    const name = document.getElementById('editPetName').value.trim();
    const type = document.getElementById('editPetType').value;
    const compartment = parseInt(document.getElementById('editPetCompartment').value);
    const dailyAmount = parseInt(document.getElementById('editPetDailyAmount').value) || 100;

    if (!name) {
        showToast('Nome é obrigatório', 'error');
        return;
    }
    // Um compartimento inválido virava NaN e era gravado como NULL no banco.
    if (!Number.isInteger(compartment)) {
        showToast('Selecione um compartimento válido', 'error');
        return;
    }

    try {
        const result = await api.updatePet(petId, {
            name,
            type,
            compartment,
            dailyAmount
        });

        if (result.success) {
            showToast('Pet atualizado!', 'success');
            closeAllModals();
            await loadPets();
        } else {
            showToast(result.message || 'Erro ao atualizar pet', 'error');
        }
    } catch (error) {
        console.error('Edit pet error:', error);
        showToast(error.message || 'Erro ao atualizar pet', 'error');
    }
}

// Funções para gerenciar múltiplos inputs de horário
function getSelectedScheduleDevice() {
    const petId = parseInt(document.getElementById('schedulePetSelect')?.value);
    const pet = state.pets.find(p => p.id === petId);
    return pet ? state.devices.find(d => d.id === pet.device_id) : null;
}

function addTimeInput() {
    const container = document.getElementById('scheduleTimesList');
    const baseGrams = getDevicePortionGrams(getSelectedScheduleDevice());
    const row = document.createElement('div');
    row.className = 'time-input-row';
    row.innerHTML = `
        <input type="time" class="schedule-time-input" required>
        <select class="schedule-dose-select">
            ${buildScheduleDoseOptionsHtml(baseGrams)}
        </select>
        <button type="button" class="btn btn-sm btn-danger remove-time-btn" onclick="removeTimeInput(this)">
            <i class="fas fa-times"></i>
        </button>
    `;
    container.appendChild(row);
    updateRemoveButtons();
}

function removeTimeInput(btn) {
    btn.closest('.time-input-row').remove();
    updateRemoveButtons();
}

function updateRemoveButtons() {
    const rows = document.querySelectorAll('#scheduleTimesList .time-input-row');
    rows.forEach((row, index) => {
        const removeBtn = row.querySelector('.remove-time-btn');
        if (removeBtn) {
            // Esconde o botão de remover se for o único
            removeBtn.style.display = rows.length > 1 ? 'block' : 'none';
        }
    });
}

function resetTimeInputs() {
    const container = document.getElementById('scheduleTimesList');
    const baseGrams = getDevicePortionGrams(getSelectedScheduleDevice());
    container.innerHTML = `
        <div class="time-input-row">
            <input type="time" class="schedule-time-input" required>
            <select class="schedule-dose-select">
                ${buildScheduleDoseOptionsHtml(baseGrams)}
            </select>
            <button type="button" class="btn btn-sm btn-danger remove-time-btn" onclick="removeTimeInput(this)" style="display:none;">
                <i class="fas fa-times"></i>
            </button>
        </div>
    `;
}

async function addSchedule() {
    const petId = parseInt(document.getElementById('schedulePetSelect').value);
    const timeRows = document.querySelectorAll('.time-input-row');
    const globalDoseRadio = document.querySelector('input[name="scheduleDose"]:checked');
    const globalDoseSize = globalDoseRadio?.value || 'medium';

    if (!petId) {
        showToast('Selecione um pet', 'error');
        return;
    }

    const pet = state.pets.find(p => p.id === petId);
    if (!pet) {
        showToast('Pet não encontrado', 'error');
        return;
    }

    const schedDevice = state.devices.find(d => d.id === pet.device_id);
    const baseGrams = getDevicePortionGrams(schedDevice);

    // Coleta todos os horários válidos com suas doses individuais
    const scheduleItems = [];
    timeRows.forEach(row => {
        const timeInput = row.querySelector('.schedule-time-input');
        const doseSelect = row.querySelector('.schedule-dose-select');

        if (timeInput && timeInput.value) {
            const individualDose = doseSelect?.value || '';
            const effectiveDoseSize = individualDose || globalDoseSize;
            const mult = DOSE_CONFIG[effectiveDoseSize]?.multiplier || 2;

            scheduleItems.push({
                time: timeInput.value,
                doseSize: effectiveDoseSize,
                grams: baseGrams * mult
            });
        }
    });

    if (scheduleItems.length === 0) {
        showToast('Defina pelo menos um horário', 'error');
        return;
    }

    const deviceId = pet.device_id;

    // Get weekday selection
    const weekdays = {
        monday: document.getElementById('day_mon')?.checked ?? true,
        tuesday: document.getElementById('day_tue')?.checked ?? true,
        wednesday: document.getElementById('day_wed')?.checked ?? true,
        thursday: document.getElementById('day_thu')?.checked ?? true,
        friday: document.getElementById('day_fri')?.checked ?? true,
        saturday: document.getElementById('day_sat')?.checked ?? true,
        sunday: document.getElementById('day_sun')?.checked ?? true,
    };

    try {
        let successCount = 0;
        let errorMessages = [];

        // Cria um schedule para cada horário (com sua dose individual ou global)
        for (const item of scheduleItems) {
            const [hour, minute] = item.time.split(':').map(Number);

            try {
                const result = await api.createSchedule({
                    deviceId,
                    petId,
                    hour,
                    minute,
                    amount: item.grams,
                    days: weekdays,
                });

                if (result.success) {
                    successCount++;
                } else {
                    errorMessages.push(result.error || `Erro às ${item.time}`);
                }
            } catch (err) {
                errorMessages.push(err.message || `Erro às ${item.time}`);
            }
        }

        if (successCount > 0) {
            const msg = successCount === 1
                ? `Horário criado para ${pet.name}!`
                : `${successCount} horários criados para ${pet.name}!`;
            showToast(msg, 'success');
            closeAllModals();
            resetTimeInputs();
            await loadSchedules();
        }

        if (errorMessages.length > 0) {
            // Mostra erros específicos (ex: "Já existe horário às 08:00")
            errorMessages.forEach(msg => showToast(msg, 'error'));
        }
    } catch (error) {
        console.error('Add schedule error:', error);
        showToast(error.message || 'Erro ao criar horário', 'error');
    }
}

async function toggleAllSchedulesActive(targetActive) {
    const actionLabel = targetActive ? 'reativar' : 'pausar';
    if (!confirm(`Deseja ${actionLabel} todos os horários programados?`)) return;

    try {
        const result = await api.bulkToggleSchedules(targetActive);
        if (result.success) {
            showToast(result.message || (targetActive ? 'Todos os horários ativados' : 'Todos os horários pausados'), 'success');
            await loadSchedules();
        } else {
            showToast(result.message || 'Erro ao atualizar horários', 'error');
        }
    } catch (error) {
        console.error('Bulk toggle schedules error:', error);
        showToast(error.message || 'Erro ao atualizar horários', 'error');
    }
}

async function toggleSchedule(scheduleId, active) {
    try {
        const result = await api.updateSchedule(scheduleId, { active });
        if (result.success) {
            showToast(`Horário ${active ? 'ativado' : 'desativado'}`, 'success');
            await loadSchedules();
        } else {
            showToast(result.message || 'Erro ao atualizar horário', 'error');
        }
    } catch (error) {
        console.error('Toggle schedule error:', error);
        showToast(error.message || 'Erro ao atualizar horário', 'error');
    }
}

async function deleteSchedule(scheduleId) {
    if (!confirm('Deseja realmente remover este horário?')) return;

    try {
        const result = await api.deleteSchedule(scheduleId);
        if (result.success) {
            showToast('Horário removido', 'success');
            await loadSchedules();
        } else {
            showToast(result.message || 'Erro ao remover horário', 'error');
        }
    } catch (error) {
        console.error('Delete schedule error:', error);
        showToast(error.message || 'Erro ao remover horário', 'error');
    }
}

function editSchedule(scheduleId) {
    const schedule = state.schedules.find(s => s.id === scheduleId);
    if (!schedule) {
        showToast('Horário não encontrado', 'error');
        return;
    }

    // Preenche o formulário
    document.getElementById('editScheduleId').value = scheduleId;
    document.getElementById('editSchedulePetName').value = schedule.pet_name || 'Pet';
    document.getElementById('editScheduleTime').value =
        `${String(schedule.hour).padStart(2, '0')}:${String(schedule.minute).padStart(2, '0')}`;

    // Seleciona a dose e mostra voltas/gramas reais do dispositivo do pet
    const scheduleDevice = state.devices.find(d => d.id === schedule.device_id);
    updateModalDosePreviews('editScheduleModal', scheduleDevice);
    const doseSize = getDoseSizeFromAmount(schedule.amount, scheduleDevice);
    document.querySelectorAll('input[name="editScheduleDose"]').forEach(radio => {
        radio.checked = (radio.value === doseSize);
    });

    // Preenche os dias
    document.getElementById('edit_day_mon').checked = schedule.monday;
    document.getElementById('edit_day_tue').checked = schedule.tuesday;
    document.getElementById('edit_day_wed').checked = schedule.wednesday;
    document.getElementById('edit_day_thu').checked = schedule.thursday;
    document.getElementById('edit_day_fri').checked = schedule.friday;
    document.getElementById('edit_day_sat').checked = schedule.saturday;
    document.getElementById('edit_day_sun').checked = schedule.sunday;

    // Mostra o modal com overlay ativo
    closeAllModals();
    showModal('editScheduleModal');
}

async function saveScheduleEdit() {
    const scheduleId = parseInt(document.getElementById('editScheduleId').value);
    const timeInput = document.getElementById('editScheduleTime').value;
    const doseRadio = document.querySelector('input[name="editScheduleDose"]:checked');

    if (!timeInput) {
        showToast('Selecione um horário', 'error');
        return;
    }

    const [hour, minute] = timeInput.split(':').map(Number);
    const dose = doseRadio ? doseRadio.value : 'medium';
    const existingSchedule = state.schedules.find(s => s.id === scheduleId);
    const scheduleDevice = existingSchedule ? state.devices.find(d => d.id === existingSchedule.device_id) : null;
    const baseGrams = getDevicePortionGrams(scheduleDevice);
    const mult = DOSE_CONFIG[dose]?.multiplier || 2;

    const updateData = {
        hour,
        minute,
        amount: baseGrams * mult,
        monday: document.getElementById('edit_day_mon').checked,
        tuesday: document.getElementById('edit_day_tue').checked,
        wednesday: document.getElementById('edit_day_wed').checked,
        thursday: document.getElementById('edit_day_thu').checked,
        friday: document.getElementById('edit_day_fri').checked,
        saturday: document.getElementById('edit_day_sat').checked,
        sunday: document.getElementById('edit_day_sun').checked,
    };

    try {
        const result = await api.updateSchedule(scheduleId, updateData);
        if (result.success) {
            showToast('Horário atualizado!', 'success');
            closeAllModals();
            await loadSchedules();
        } else {
            showToast(result.message || 'Erro ao atualizar horário', 'error');
        }
    } catch (error) {
        console.error('Update schedule error:', error);
        showToast(error.message || 'Erro ao atualizar horário', 'error');
    }
}

async function linkDevice() {
    const deviceId = document.getElementById('deviceId').value.trim();
    const deviceName = document.getElementById('deviceName').value.trim();

    if (!deviceId || !deviceName) {
        showToast('Preencha todos os campos', 'error');
        return;
    }

    try {
        const result = await api.linkDevice(deviceId, deviceName);
        if (result.success) {
            showToast('Dispositivo vinculado com sucesso!', 'success');
            closeAllModals();
            await loadDevices();
        } else {
            showToast(result.message || 'Erro ao vincular dispositivo', 'error');
        }
    } catch (error) {
        console.error('Link device error:', error);
        showToast(error.message || 'Erro ao vincular dispositivo', 'error');
    }
}

async function unlinkDevice(deviceId, deviceName) {
    if (!confirm(`Deseja realmente desvincular ${deviceName}?`)) return;

    try {
        const result = await api.deleteDevice(deviceId);
        if (result.success) {
            showToast('Dispositivo desvinculado', 'success');
            await loadDevices();
            await loadPets();
        } else {
            showToast(result.message || 'Erro ao desvincular dispositivo', 'error');
        }
    } catch (error) {
        console.error('Unlink device error:', error);
        showToast(error.message || 'Erro ao desvincular dispositivo', 'error');
    }
}

async function restartDevice(deviceId) {
    if (!confirm('Deseja realmente reiniciar este dispositivo?')) return;

    try {
        const result = await api.restartDevice(deviceId);
        if (result.success) {
            showToast('Comando de reinicialização enviado', 'success');
        } else {
            showToast(result.message || 'Erro ao reiniciar dispositivo', 'error');
        }
    } catch (error) {
        console.error('Restart device error:', error);
        showToast(error.message || 'Erro ao reiniciar dispositivo', 'error');
    }
}

// Toggle Power Save Mode
async function togglePowerSave(deviceId, enabled) {
    try {
        const result = await api.updateDevicePowerSave(deviceId, enabled);
        if (result.success) {
            // Atualizar estado local
            const device = state.devices.find(d => d.id === deviceId);
            if (device) {
                device.power_save = enabled ? 1 : 0;
            }
            showToast(enabled ? 'Modo Economia ativado' : 'Modo Economia desativado', 'success');
        } else {
            showToast(result.message || 'Erro ao alterar modo economia', 'error');
            // Reverter checkbox
            loadDevices();
        }
    } catch (error) {
        console.error('Toggle power save error:', error);
        showToast(error.message || 'Erro ao alterar modo economia', 'error');
        // Reverter checkbox
        loadDevices();
    }
}

// Edit Device
function showEditDeviceModal(deviceId, deviceName) {
    document.getElementById('editDeviceId').value = deviceId;
    document.getElementById('editDeviceName').value = deviceName;
    showModal('editDeviceModal');
}

async function saveDeviceEdit() {
    const deviceId = document.getElementById('editDeviceId').value;
    const name = document.getElementById('editDeviceName').value.trim();

    if (!name) {
        showToast('Digite um nome para o dispositivo', 'error');
        return;
    }

    try {
        const result = await api.updateDevice(deviceId, { name });
        if (result.success) {
            showToast('Dispositivo atualizado!', 'success');
            closeAllModals();
            await loadDevices();
        } else {
            showToast(result.message || 'Erro ao atualizar dispositivo', 'error');
        }
    } catch (error) {
        console.error('Edit device error:', error);
        showToast(error.message || 'Erro ao atualizar dispositivo', 'error');
    }
}

// ===================================
// PORTION & MOTOR CALIBRATION
// ===================================

function clampPortionTurns(turns) {
    const n = Number(turns);
    if (!Number.isFinite(n)) return DEFAULT_PORTION_STEPS / MOTOR_STEPS_PER_REV;
    const stepped = Math.round(n / PORTION_TURNS_STEP) * PORTION_TURNS_STEP;
    return Number(Math.max(MIN_PORTION_TURNS, Math.min(MAX_PORTION_TURNS, stepped)).toFixed(2));
}

function getSelectedPortionDelayUs() {
    const radio = document.querySelector('input[name="portionMotorDelay"]:checked');
    const val = Number(radio?.value);
    return Number.isFinite(val) && val >= 900 ? val : DEFAULT_MOTOR_DELAY_US;
}

function getSelectedPortionGrams() {
    const input = document.getElementById('portionGramsInput');
    const val = Math.round(Number(input?.value));
    if (!Number.isFinite(val) || val < MIN_PORTION_GRAMS) return DEFAULT_PORTION_GRAMS;
    return Math.min(MAX_PORTION_GRAMS, val);
}

function refreshPortionPreview() {
    const slider = document.getElementById('portionTurnsSlider');
    if (slider) onPortionSliderInput(slider.value);
}

function onPortionSliderInput(rawValue) {
    const turns = clampPortionTurns(rawValue);
    const steps = Math.round(turns * MOTOR_STEPS_PER_REV);
    const delayUs = getSelectedPortionDelayUs();
    const grams = getSelectedPortionGrams();
    const slider = document.getElementById('portionTurnsSlider');

    if (slider) {
        slider.value = String(turns);
        slider.style.setProperty('--attr-min', slider.min || String(MIN_PORTION_TURNS));
        slider.style.setProperty('--attr-max', slider.max || String(MAX_PORTION_TURNS));
        slider.style.setProperty('--control-value', String(turns));
        slider.setAttribute('aria-valuetext', formatTurnsPtBR(turns));
    }

    const turnsText = formatTurnsPtBR(turns);
    const output = document.getElementById('portionTurnsOutput');
    if (output) output.textContent = turnsText;

    const meta = document.getElementById('portionStepsMeta');
    if (meta) {
        meta.textContent = `${formatMotorSeconds(steps, delayUs)} • ${steps.toLocaleString('pt-BR')} passos`;
    }

    const previewMap = [
        ['Small', 1],
        ['Medium', 2],
        ['Large', 3],
    ];
    previewMap.forEach(([key, mult]) => {
        const turnsEl = document.getElementById(`portionPreview${key}`);
        const timeEl = document.getElementById(`portionPreview${key}Time`);
        if (turnsEl) turnsEl.textContent = formatTurnsPtBR(turns * mult);
        if (timeEl) timeEl.textContent = `~${grams * mult}g • ${formatMotorSeconds(steps * mult, delayUs)}`;
    });
}

function stepPortionSlider(delta) {
    const slider = document.getElementById('portionTurnsSlider');
    if (!slider) return;
    const current = Number(slider.value) || (DEFAULT_PORTION_STEPS / MOTOR_STEPS_PER_REV);
    onPortionSliderInput(current + delta);
}

function resetPortionSlider() {
    const gramsInput = document.getElementById('portionGramsInput');
    if (gramsInput) gramsInput.value = String(DEFAULT_PORTION_GRAMS);
    const reverseToggle = document.getElementById('portionReverseToggle');
    if (reverseToggle) reverseToggle.checked = false;
    const fastRadio = document.querySelector('input[name="portionMotorDelay"][value="1200"]');
    if (fastRadio) fastRadio.checked = true;
    onPortionSliderInput(DEFAULT_PORTION_STEPS / MOTOR_STEPS_PER_REV);
}

function selectClosestMotorDelayPreset(delayUs) {
    const presets = [1200, 1800, 2500];
    let best = presets[0];
    for (const p of presets) {
        if (Math.abs(p - delayUs) < Math.abs(best - delayUs)) best = p;
    }
    const radio = document.querySelector(`input[name="portionMotorDelay"][value="${best}"]`);
    if (radio) radio.checked = true;
}

function showPortionModal(deviceId) {
    const device = state.devices.find(d => d.id === deviceId);
    if (!device) {
        showToast('Dispositivo não encontrado', 'error');
        return;
    }

    const isOnline = device.is_online || device.online || device.status === 'online';
    const powerSaveEnabled = device.power_save === 1 || device.power_save === true;

    document.getElementById('portionDeviceId').value = device.id;
    document.getElementById('portionDeviceName').textContent = device.name || device.device_id;
    document.getElementById('portionDeviceStatus').textContent = isOnline ? 'Online' : 'Offline';

    const gramsInput = document.getElementById('portionGramsInput');
    if (gramsInput) gramsInput.value = String(getDevicePortionGrams(device));

    const reverseToggle = document.getElementById('portionReverseToggle');
    if (reverseToggle) reverseToggle.checked = device.motor_reverse === true || device.motor_reverse === 1;

    selectClosestMotorDelayPreset(getDeviceMotorDelayUs(device));

    const hintEl = document.getElementById('portionDeviceHint');
    const testBtn = document.getElementById('testPortionBtn');
    const unjamBtn = document.getElementById('unjamMotorBtn');

    if (!isOnline) {
        hintEl.textContent = 'Dispositivo offline: você pode salvar a calibração agora e ela será sincronizada assim que reconectar. Para testar ou destravar agora, ligue o alimentador.';
        hintEl.style.display = 'block';
        testBtn.disabled = true;
        testBtn.title = 'Dispositivo offline';
        if (unjamBtn) { unjamBtn.disabled = true; unjamBtn.title = 'Dispositivo offline'; }
    } else if (powerSaveEnabled) {
        hintEl.textContent = 'Modo Economia ativo (Deep Sleep): testes e destravamento só executam quando o ESP32 acordar. Desative temporariamente o Modo Economia para calibrar em tempo real.';
        hintEl.style.display = 'block';
        testBtn.disabled = false;
        testBtn.title = '';
        if (unjamBtn) { unjamBtn.disabled = false; unjamBtn.title = ''; }
    } else {
        hintEl.style.display = 'none';
        testBtn.disabled = false;
        testBtn.title = '';
        if (unjamBtn) { unjamBtn.disabled = false; unjamBtn.title = ''; }
    }

    onPortionSliderInput(getDevicePortionTurns(device));
    showModal('portionModal');
}

async function testPortionNow() {
    const deviceId = parseInt(document.getElementById('portionDeviceId').value);
    const slider = document.getElementById('portionTurnsSlider');
    const testBtn = document.getElementById('testPortionBtn');
    if (!deviceId || !slider) return;

    const turns = clampPortionTurns(slider.value);
    const steps = Math.round(turns * MOTOR_STEPS_PER_REV);
    const motorReverse = Boolean(document.getElementById('portionReverseToggle')?.checked);
    const motorStepDelayUs = getSelectedPortionDelayUs();

    if (testBtn) testBtn.disabled = true;

    try {
        const result = await api.testDevicePortion(deviceId, {
            portion_steps: steps,
            motor_reverse: motorReverse,
            motor_step_delay_us: motorStepDelayUs,
        });
        if (result.success) {
            showToast(`Teste enviado (${formatTurnsPtBR(turns)})! O motor deve girar em até 5s.`, 'success');
        } else {
            showToast(result.message || 'Erro ao enviar teste', 'error');
        }
    } catch (error) {
        console.error('Test portion error:', error);
        showToast(error.message || 'Erro ao testar porção', 'error');
    } finally {
        setTimeout(() => {
            const device = state.devices.find(d => d.id === deviceId);
            const isOnline = device && (device.is_online || device.online || device.status === 'online');
            if (testBtn && isOnline) testBtn.disabled = false;
        }, 3000);
    }
}

async function unjamPortionMotor() {
    const deviceId = parseInt(document.getElementById('portionDeviceId').value);
    const unjamBtn = document.getElementById('unjamMotorBtn');
    if (!deviceId) return;

    if (unjamBtn) unjamBtn.disabled = true;
    try {
        const result = await api.unjamDevice(deviceId);
        if (result.success) {
            showToast('Destravamento (vai-e-vem) enviado! Aguarde até 5s.', 'success');
        } else {
            showToast(result.message || 'Erro ao enviar destravamento', 'error');
        }
    } catch (error) {
        console.error('Unjam error:', error);
        showToast(error.message || 'Erro ao destravar motor', 'error');
    } finally {
        setTimeout(() => {
            const device = state.devices.find(d => d.id === deviceId);
            const isOnline = device && (device.is_online || device.online || device.status === 'online');
            if (unjamBtn && isOnline) unjamBtn.disabled = false;
        }, 4000);
    }
}

async function savePortionSetting() {
    const deviceId = parseInt(document.getElementById('portionDeviceId').value);
    const slider = document.getElementById('portionTurnsSlider');
    if (!deviceId || !slider) return;

    const turns = clampPortionTurns(slider.value);
    const steps = Math.round(turns * MOTOR_STEPS_PER_REV);
    const gramsRaw = Number(document.getElementById('portionGramsInput')?.value);
    if (!Number.isInteger(gramsRaw) || gramsRaw < MIN_PORTION_GRAMS || gramsRaw > MAX_PORTION_GRAMS) {
        showToast(`Informe um peso inteiro entre ${MIN_PORTION_GRAMS}g e ${MAX_PORTION_GRAMS}g`, 'error');
        return;
    }
    const motorReverse = Boolean(document.getElementById('portionReverseToggle')?.checked);
    const motorStepDelayUs = getSelectedPortionDelayUs();

    try {
        const result = await api.updateDevicePortion(deviceId, {
            portion_steps: steps,
            portion_grams: gramsRaw,
            motor_reverse: motorReverse,
            motor_step_delay_us: motorStepDelayUs,
        });
        if (result.success) {
            const device = state.devices.find(d => d.id === deviceId);
            const gramsChanged = device && getDevicePortionGrams(device) !== gramsRaw;
            if (device) {
                device.portion_steps = result.data?.portion_steps ?? steps;
                device.portion_turns = result.data?.portion_turns ?? turns;
                device.portion_grams = result.data?.portion_grams ?? gramsRaw;
                device.motor_reverse = result.data?.motor_reverse ?? motorReverse;
                device.motor_step_delay_us = result.data?.motor_step_delay_us ?? motorStepDelayUs;
            }
            renderDevicesList();
            if (gramsChanged) {
                await loadSchedules();
            }
            showToast(`Calibração salva: ${formatTurnsPtBR(turns)} (~${gramsRaw}g)! Sincronizando com o ESP32...`, 'success');
            closeAllModals();
        } else {
            showToast(result.message || 'Erro ao salvar calibração', 'error');
        }
    } catch (error) {
        console.error('Save portion error:', error);
        showToast(error.message || 'Erro ao salvar calibração', 'error');
    }
}

// ===================================
// SENSOR HC-SR04 CALIBRATION
// ===================================

function getLiveSensorDistanceCm(device) {
    if (!device) return null;
    const status = state.deviceStatus[device.device_id];
    const dist = safeNumber(status?.distance_cm ?? device.distance_cm, 0, 400);
    return dist;
}

function refreshSensorLiveReading(device) {
    const el = document.getElementById('sensorCurrentReading');
    if (!el || !device) return;
    const dist = getLiveSensorDistanceCm(device);
    const status = state.deviceStatus[device.device_id];
    const level = safeNumber(status?.food_level ?? device.food_level, 0, 100);

    if (dist !== null) {
        const distStr = dist.toLocaleString('pt-BR', { maximumFractionDigits: 1 });
        el.textContent = level !== null ? `${distStr} cm (${level}% atual)` : `${distStr} cm`;
    } else if (level !== null) {
        el.textContent = `${level}% (clique em "Ler agora" para medir em cm)`;
    } else {
        el.textContent = 'Sem leitura ainda — clique em "Ler agora"';
    }
}

function updateSensorPreview() {
    const deviceId = parseInt(document.getElementById('sensorDeviceId')?.value);
    const device = state.devices.find(d => d.id === deviceId);
    const dist = getLiveSensorDistanceCm(device);
    const full = Number(document.getElementById('sensorDistFull')?.value);
    const empty = Number(document.getElementById('sensorDistEmpty')?.value);
    const pctEl = document.getElementById('sensorPreviewPercent');
    const fillEl = document.getElementById('sensorPreviewFill');
    if (!pctEl || !fillEl) return;

    if (!Number.isFinite(full) || !Number.isFinite(empty) || empty < full + 3) {
        pctEl.textContent = 'Vazio deve ser ≥ Cheio + 3 cm';
        fillEl.style.width = '0%';
        return;
    }

    if (dist === null) {
        pctEl.textContent = 'Sem distância medida';
        fillEl.style.width = '0%';
        return;
    }

    let pct;
    if (dist <= full) pct = 100;
    else if (dist >= empty) pct = 0;
    else pct = Math.round((100 * (empty - dist)) / (empty - full));

    pctEl.textContent = `${pct}% (${dist.toLocaleString('pt-BR', { maximumFractionDigits: 1 })} cm)`;
    fillEl.style.width = `${pct}%`;
    fillEl.className = `food-level-fill ${pct > 50 ? 'level-high' : pct > 20 ? 'level-medium' : 'level-low'}`;
}

function showSensorModal(deviceId) {
    const device = state.devices.find(d => d.id === deviceId);
    if (!device) {
        showToast('Dispositivo não encontrado', 'error');
        return;
    }

    const isOnline = device.is_online || device.online || device.status === 'online';
    document.getElementById('sensorDeviceId').value = device.id;
    document.getElementById('sensorDeviceName').textContent = device.name || device.device_id;
    document.getElementById('sensorDeviceStatus').textContent = isOnline ? 'Online' : 'Offline';
    document.getElementById('sensorDistFull').value = String(device.sensor_dist_full ?? 3);
    document.getElementById('sensorDistEmpty').value = String(device.sensor_dist_empty ?? 30);
    const capEl = document.getElementById('sensorTankCapacity');
    if (capEl) capEl.value = String(device.tank_capacity_grams ?? 1500);

    const readBtn = document.getElementById('sensorReadNowBtn');
    if (readBtn) {
        readBtn.disabled = !isOnline;
        readBtn.title = isOnline ? '' : 'Dispositivo offline';
    }

    refreshSensorLiveReading(device);
    updateSensorPreview();
    showModal('sensorModal');
}

async function requestSensorReading() {
    const deviceId = parseInt(document.getElementById('sensorDeviceId').value);
    const device = state.devices.find(d => d.id === deviceId);
    if (!device) return;

    try {
        await api.checkDeviceLevel(device.device_id);
        showToast('Leitura solicitada! Aguardando distância do ESP32 (até 5s)...', 'info');
    } catch (error) {
        console.error('Request sensor reading error:', error);
        showToast(error.message || 'Erro ao solicitar leitura do sensor', 'error');
    }
}

function useLiveSensorDistance(target) {
    const deviceId = parseInt(document.getElementById('sensorDeviceId').value);
    const device = state.devices.find(d => d.id === deviceId);
    const dist = getLiveSensorDistanceCm(device);

    if (dist === null) {
        showToast('Clique em "Ler agora" primeiro para medir a distância real do sensor.', 'warning');
        return;
    }

    const rounded = Math.max(2, Math.min(200, Math.round(dist)));
    const inputId = target === 'full' ? 'sensorDistFull' : 'sensorDistEmpty';
    document.getElementById(inputId).value = String(rounded);
    updateSensorPreview();
}

function resetSensorDefaults() {
    document.getElementById('sensorDistFull').value = '3';
    document.getElementById('sensorDistEmpty').value = '30';
    const capEl = document.getElementById('sensorTankCapacity');
    if (capEl) capEl.value = '1500';
    updateSensorPreview();
}

async function saveSensorCalibration() {
    const deviceId = parseInt(document.getElementById('sensorDeviceId').value);
    const full = Math.round(Number(document.getElementById('sensorDistFull').value));
    const empty = Math.round(Number(document.getElementById('sensorDistEmpty').value));
    const capEl = document.getElementById('sensorTankCapacity');
    const capacity = capEl ? Math.round(Number(capEl.value)) : 1500;

    if (!Number.isInteger(full) || !Number.isInteger(empty) || full < 2 || empty > 200) {
        showToast('Use distâncias inteiras entre 2 e 200 cm', 'error');
        return;
    }
    if (empty < full + 3) {
        showToast('A distância de reservatório VAZIO precisa ser pelo menos 3 cm maior que CHEIO', 'error');
        return;
    }
    if (!Number.isInteger(capacity) || capacity < 200 || capacity > 10000) {
        showToast('Capacidade do reservatório deve ficar entre 200 e 10000 g', 'error');
        return;
    }

    try {
        const result = await api.updateDeviceSensor(deviceId, full, empty, capacity);
        if (result.success) {
            const device = state.devices.find(d => d.id === deviceId);
            if (device) {
                device.sensor_dist_full = full;
                device.sensor_dist_empty = empty;
                device.tank_capacity_grams = capacity;
            }
            renderDevicesList();
            renderFoodLevels();
            showToast(`Sensor calibrado (${full}–${empty} cm · pote ${capacity}g)!`, 'success');
            closeAllModals();
        } else {
            showToast(result.message || 'Erro ao salvar sensor', 'error');
        }
    } catch (error) {
        console.error('Save sensor error:', error);
        showToast(error.message || 'Erro ao salvar calibração do sensor', 'error');
    }
}

async function scaleAllSchedules(factor) {
    const label = factor > 1 ? '+10%' : '-10%';
    if (!confirm(`Ajustar a quantidade de todos os horários programados em ${label}?`)) return;
    try {
        const res = await api.scaleSchedules(factor);
        if (res.success) {
            showToast(res.message || `Dieta ajustada em ${label}!`, 'success');
            await loadSchedules();
            renderFoodLevels();
        } else {
            showToast(res.message || 'Erro ao ajustar dieta', 'error');
        }
    } catch (err) {
        showToast(err.message || 'Erro ao ajustar dieta', 'error');
    }
}

async function loadAlertSettings() {
    try {
        const res = await api.getAlertSettings();
        if (!res.success || !res.data) return;
        const urlEl = document.getElementById('alertWebhookUrl');
        const thrEl = document.getElementById('alertLowThreshold');
        const chatEl = document.getElementById('alertTelegramChatId');
        const hintEl = document.getElementById('alertTelegramTokenHint');
        if (urlEl) urlEl.value = res.data.webhook_url || '';
        if (thrEl) thrEl.value = String(res.data.low_food_threshold || 20);
        if (chatEl) chatEl.value = res.data.telegram_chat_id || '';
        if (hintEl) {
            hintEl.textContent = res.data.has_telegram_token
                ? '✓ Token já configurado (deixe em branco para manter).'
                : 'Opcional: informe token de um bot do @BotFather.';
        }
    } catch {
        // silencioso no boot
    }
}

async function saveAlertSettings() {
    const webhook_url = document.getElementById('alertWebhookUrl')?.value?.trim() || '';
    const low_food_threshold = parseInt(document.getElementById('alertLowThreshold')?.value || '20', 10);
    const telegram_bot_token = document.getElementById('alertTelegramToken')?.value?.trim() || '';
    const telegram_chat_id = document.getElementById('alertTelegramChatId')?.value?.trim() || '';

    try {
        const res = await api.saveAlertSettings({
            webhook_url,
            low_food_threshold,
            telegram_bot_token: telegram_bot_token || undefined,
            telegram_chat_id,
        });
        if (res.success) {
            const tokEl = document.getElementById('alertTelegramToken');
            if (tokEl) tokEl.value = '';
            await loadAlertSettings();
            showToast(res.message || 'Alertas salvos!', 'success');
        } else {
            showToast(res.message || 'Erro ao salvar alertas', 'error');
        }
    } catch (err) {
        showToast(err.message || 'Erro ao salvar alertas', 'error');
    }
}

async function testAlertSettings() {
    try {
        const res = await api.testAlertSettings();
        showToast(res.message || 'Teste disparado!', res.success ? 'success' : 'warning');
    } catch (err) {
        showToast(err.message || 'Erro ao enviar teste de alerta', 'error');
    }
}

// ===================================
// UI HELPERS
// ===================================

function switchTab(tabName) {
    // Hide all tabs
    document.querySelectorAll('.tab').forEach(tab => tab.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach(content => content.classList.remove('active'));

    // Show selected tab
    document.querySelector(`.tab[onclick="switchTab('${tabName}')"]`).classList.add('active');
    document.getElementById(`${tabName}Tab`).classList.add('active');

    // Load data if needed
    if (tabName === 'history') {
        loadHistory();
    }
}

function updateClock() {
    const now = new Date();
    const timeStr = now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    document.getElementById('currentTime').textContent = timeStr;
}

function updateConnectionStatus() {
    const status = document.getElementById('connectionStatus');
    const icon = document.getElementById('wifiStatus');

    if (ws && ws.isConnected()) {
        status.textContent = 'Conectado';
        icon.className = 'fas fa-wifi';
        icon.style.color = '#48bb78';
    } else {
        status.textContent = 'Desconectado';
        icon.className = 'fas fa-wifi';
        icon.style.color = '#f56565';
    }
}

function updateDeviceSelects() {
    const selects = ['petDeviceSelect', 'historyDeviceFilter'];

    selects.forEach(selectId => {
        const select = document.getElementById(selectId);
        if (!select) return;

        const currentValue = select.value;
        const placeholder = selectId === 'historyDeviceFilter'
            ? '<option value="">Todos os dispositivos</option>'
            : '<option value="">Selecione...</option>';
        select.innerHTML = placeholder +
            state.devices.map(d => `<option value="${d.id}">${esc(d.name)}</option>`).join('');
        select.value = currentValue;
    });
}

// ===================================
// MODALS
// ===================================

// Popula TODOS os selects de pet: modais (alimentar/agendar) e filtro do histórico
function updatePetSelects() {
    ['feedPetSelect', 'schedulePetSelect'].forEach(selectId => {
        const select = document.getElementById(selectId);
        if (!select) return;
        select.innerHTML = '<option value="">Selecione um pet...</option>' +
            state.pets.map(p => {
                const device = state.devices.find(d => d.id === p.device_id);
                const deviceName = device ? ` (${esc(device.name)})` : '';
                return `<option value="${p.id}">${getPetEmoji(p.type)} ${esc(p.name)}${deviceName}</option>`;
            }).join('');
    });

    const histSelect = document.getElementById('historyPetFilter');
    if (histSelect) {
        const currentValue = histSelect.value;
        histSelect.innerHTML = '<option value="">Todos os pets</option>' +
            state.pets.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
        histSelect.value = currentValue;
    }
}

function showFeedNowModal(preselectedPetId = null) {
    updatePetSelects();
    // Reset form (ou pré-seleciona o pet quando clicado no card do Dashboard)
    const select = document.getElementById('feedPetSelect');
    document.querySelector('input[name="feedDose"][value="small"]').checked = true;

    if (preselectedPetId && state.pets.some(p => p.id === preselectedPetId)) {
        select.value = String(preselectedPetId);
        updateFeedPetInfo();
    } else {
        select.value = '';
        document.getElementById('feedPetInfo').style.display = 'none';
        updateModalDosePreviews('feedNowModal', null);
    }

    document.getElementById('modalOverlay').classList.add('active');
    document.getElementById('feedNowModal').classList.add('active');
}

function showAddPetModal() {
    updateDeviceSelects();
    // Reset form
    document.getElementById('petDeviceSelect').value = '';
    document.getElementById('petName').value = '';
    document.getElementById('petType').value = 'cat';
    document.getElementById('petCompartment').value = '1';
    document.getElementById('petDailyAmount').value = '100';

    document.getElementById('modalOverlay').classList.add('active');
    document.getElementById('addPetModal').classList.add('active');
}

function showAddScheduleModal() {
    updatePetSelects();
    // Reset form
    document.getElementById('schedulePetSelect').value = '';
    const petInfo = document.getElementById('schedulePetInfo');
    if (petInfo) petInfo.style.display = 'none';

    // Reset time inputs
    resetTimeInputs();

    // Reset dose to medium
    const mediumDose = document.querySelector('input[name="scheduleDose"][value="medium"]');
    if (mediumDose) mediumDose.checked = true;
    updateModalDosePreviews('addScheduleModal', null);

    // Reset all days to checked
    ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].forEach(day => {
        const checkbox = document.getElementById(`day_${day}`);
        if (checkbox) checkbox.checked = true;
    });

    document.getElementById('modalOverlay').classList.add('active');
    document.getElementById('addScheduleModal').classList.add('active');
}

function showLinkDeviceModal() {
    // Reset form
    document.getElementById('deviceId').value = '';
    document.getElementById('deviceName').value = '';

    document.getElementById('modalOverlay').classList.add('active');
    document.getElementById('linkDeviceModal').classList.add('active');
}

function showModal(modalId) {
    document.getElementById('modalOverlay').classList.add('active');
    document.getElementById(modalId).classList.add('active');
}

function closeAllModals() {
    document.querySelectorAll('.modal').forEach(modal => modal.classList.remove('active'));
    document.getElementById('modalOverlay').classList.remove('active');
}

// ===================================
// TOAST NOTIFICATIONS
// ===================================

function showToast(message, type = 'info', duration = null) {
    const toast = document.getElementById('toast');
    const icons = {
        success: 'check-circle',
        error: 'exclamation-circle',
        warning: 'exclamation-triangle',
        info: 'info-circle',
    };

    // A mensagem entra como TEXTO, nunca como HTML: ela carrega pet_name vindo
    // do ESP32 e mensagens montadas pelo servidor.
    toast.textContent = '';
    const icon = document.createElement('i');
    icon.className = `fas fa-${icons[type] || 'info-circle'}`;
    toast.appendChild(icon);
    toast.appendChild(document.createTextNode(' ' + String(message ?? '')));
    toast.className = `toast toast-${type} show`;

    setTimeout(() => {
        toast.classList.remove('show');
    }, duration || CONFIG.TOAST_DURATION);
}

// ===================================
// HELPERS
// ===================================

function getPetEmoji(type) {
    const emojis = {
        cat: '🐱',
        dog: '🐶',
        bird: '🐦',
        other: '🐾',
    };
    return emojis[type] || '🐾';
}

function getPetTypeLabel(type) {
    const labels = {
        cat: 'Gato',
        dog: 'Cachorro',
        bird: 'Pássaro',
        other: 'Outro',
    };
    return labels[type] || type;
}

function getTriggerLabel(trigger) {
    const labels = {
        manual: 'Manual',
        scheduled: 'Programado',
        scheduled_offline: 'Programado (Offline)',
        remote: 'Remoto',
        app: 'Aplicativo',
        button: 'Botão',
        voice: 'Voz',
        api: 'API',
        presence: 'Presença',
    };
    return labels[trigger] || trigger;
}

// ===================================
// DELEGAÇÃO DE EVENTOS
// ===================================

// Botões que precisam do NOME do pet/dispositivo usam data-action + data-id
// em vez de interpolar o nome dentro de onclick="fn(1, 'nome')". Além de
// eliminar a injeção, conserta o caso real de um nome com apóstrofo
// (ex.: D'Artagnan), que antes quebrava o botão silenciosamente.
document.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-action]');
    if (!btn) return;

    const id = Number(btn.dataset.id);
    if (!Number.isFinite(id)) return;

    switch (btn.dataset.action) {
        case 'delete-pet': {
            const pet = state.pets.find((p) => p.id === id);
            if (pet) deletePet(pet.id, pet.name);
            break;
        }
        case 'adjust-portion': {
            showPortionModal(id);
            break;
        }
        case 'calibrate-sensor': {
            showSensorModal(id);
            break;
        }
        case 'edit-device': {
            const device = state.devices.find((d) => d.id === id);
            if (device) showEditDeviceModal(device.id, device.name);
            break;
        }
        case 'unlink-device': {
            const device = state.devices.find((d) => d.id === id);
            if (device) unlinkDevice(device.id, device.name);
            break;
        }
    }
});

// Fecha qualquer modal aberto ao pressionar Escape
document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && document.querySelector('.modal.active')) {
        closeAllModals();
    }
});

// ===================================
// DEVICE TOKEN
// ===================================

// Mostra o email do usuário para configurar ESP32
function loadUserEmail() {
    const emailInput = document.getElementById('userEmail');
    if (emailInput && state.user && state.user.email) {
        emailInput.value = state.user.email;
    }
}

function copyUserEmail() {
    const emailInput = document.getElementById('userEmail');
    if (emailInput && emailInput.value) {
        navigator.clipboard.writeText(emailInput.value).then(() => {
            showToast('Email copiado!', 'success');
        }).catch(err => {
            // Fallback for older browsers
            emailInput.select();
            document.execCommand('copy');
            showToast('Email copiado!', 'success');
        });
    }
}
