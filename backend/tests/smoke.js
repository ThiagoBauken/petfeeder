/*
 * Testes de fumaça / regressão da API do PetFeeder.
 *
 * Exigem o servidor rodando. Em outro terminal:
 *   cd backend && npm run dev
 * Depois:
 *   npm test
 *
 * Aponte para outro host com:  BASE_URL=http://meu-host:3000 npm test
 */
const WebSocket = require('ws');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
let pass = 0, fail = 0;
const ok = (cond, label) => {
  if (cond) { pass++; console.log('  ✅', label); }
  else { fail++; console.log('  ❌', label); }
};
const section = (t) => console.log(`\n--- ${t} ---`);

async function j(method, path, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* resposta sem corpo JSON */ }
  return { status: res.status, data };
}

(async () => {
  const t = Date.now().toString(36);
  const email = `u1${t}@pf.dev`;
  const email2 = `u2${t}@pf.dev`;
  const DEV_A = 'PF_A' + t.slice(-5).toUpperCase();
  const DEV_B = 'PF_B' + t.slice(-5).toUpperCase();
  const DEV_C = 'PF_C' + t.slice(-5).toUpperCase();

  let r = await j('GET', '/health');
  if (r.status !== 200) {
    console.error(`\n❌ Servidor não respondeu em ${BASE}. Suba com "npm run dev" antes de rodar os testes.\n`);
    process.exit(1);
  }

  section('Entradas inválidas não podem derrubar o processo');
  r = await j('POST', '/api/auth/register', { name: 'X', email: `bad${t}@pf.dev`, password: 123 });
  ok(r.status === 400, 'register com password não-string -> 400');
  r = await j('POST', '/api/auth/login', { email: `bad${t}@pf.dev`, password: 123 });
  ok(r.status === 400, 'login com password não-string -> 400');
  r = await j('POST', '/api/devices/auto-register', { deviceId: 12345, email });
  ok(r.status === 400, 'auto-register com deviceId não-string -> 400');
  r = await j('GET', '/health');
  ok(r.status === 200, 'servidor continua vivo após entradas inválidas');

  section('Contas');
  r = await j('POST', '/api/auth/register', { name: 'User1', email, password: 'senha123' });
  ok(r.data?.success, 'registro do usuário 1');
  const token = r.data.data.accessToken;
  const refreshToken = r.data.data.refreshToken;
  const auth = { Authorization: `Bearer ${token}` };

  r = await j('POST', '/api/auth/register', { name: 'User2', email: email2, password: 'senha123' });
  ok(r.data?.success, 'registro do usuário 2');
  const auth2 = { Authorization: `Bearer ${r.data.data.accessToken}` };

  section('Autenticação de dispositivo (X-Device-Secret)');
  r = await j('POST', '/api/devices/link', { deviceId: DEV_A, name: 'Alim A' }, auth);
  ok(r.data?.success && r.data.data.device_secret, 'vincular dispositivo devolve device_secret');
  const secretA = r.data.data.device_secret;
  const devAId = r.data.data.id;

  r = await j('POST', '/api/devices/link', { deviceId: DEV_B, name: 'Alim B' }, auth);
  const secretB = r.data.data.device_secret;
  const devBId = r.data.data.id;

  r = await j('GET', `/api/devices/${DEV_A}/schedules`);
  ok(r.status === 401, 'rota do ESP32 sem segredo -> 401');
  r = await j('GET', `/api/devices/${DEV_A}/schedules`, undefined, { 'X-Device-Secret': secretA });
  ok(r.status === 200, 'rota do ESP32 com segredo -> 200');
  r = await j('GET', `/api/devices/${DEV_A}/schedules`, undefined, { 'X-Device-Secret': secretB });
  ok(r.status === 401, 'segredo de outro dispositivo -> 401');

  r = await j('POST', '/api/devices/link', { deviceId: DEV_C, name: 'Alim C' }, auth2);
  const devCId = r.data.data.id;

  section('Isolamento entre contas');
  r = await j('POST', '/api/pets', { deviceId: devAId, name: 'Rex', type: 'dog', compartment: 1, dailyAmount: 100 }, auth);
  ok(r.data?.success, 'criar pet no dispositivo A');
  const petA = r.data.data.id;
  r = await j('POST', '/api/pets', { deviceId: devBId, name: 'Mia', type: 'cat', compartment: 1, dailyAmount: 50 }, auth);
  const petB = r.data.data.id;

  r = await j('PUT', `/api/pets/${petA}`, { deviceId: devCId }, auth);
  ok(r.status === 404, 'apontar pet para dispositivo de outra conta -> 404');
  r = await j('GET', `/api/devices/${DEV_C}/status`, undefined, auth);
  ok(r.status === 404, 'status de dispositivo de outra conta -> 404');

  section('Horários: isolamento por dispositivo e id estável');
  const dias = { monday: true, tuesday: true, wednesday: true, thursday: true, friday: true, saturday: true, sunday: true };
  r = await j('POST', '/api/schedules', { petId: petA, hour: 8, minute: 0, amount: 100, days: dias }, auth);
  ok(r.data?.success, 'horário 08:00 para o pet A');
  r = await j('POST', '/api/schedules', { petId: petB, hour: 8, minute: 0, amount: 50, days: dias }, auth);
  ok(r.data?.success, 'horário 08:00 para o pet B (mesmo minuto, outro dispositivo)');

  r = await j('GET', `/api/devices/${DEV_A}/schedules`, undefined, { 'X-Device-Secret': secretA });
  const schedA = r.data?.data || [];
  ok(schedA.length === 1, `dispositivo A recebe apenas o próprio horário (recebeu ${schedA.length})`);
  ok(schedA[0]?.pet === 'Rex', 'e é o horário do pet correto');
  ok(Number.isInteger(schedA[0]?.id), 'payload traz o id do horário (chave da trava anti-reexecução)');

  r = await j('GET', `/api/devices/${DEV_B}/schedules`, undefined, { 'X-Device-Secret': secretB });
  const schedB = r.data?.data || [];
  ok(schedB.length === 1 && schedB[0].pet === 'Mia', 'dispositivo B recebe apenas o próprio horário');
  ok(schedA[0]?.id !== schedB[0]?.id, 'ids distintos: um pet não anula a marcação do outro');

  section('Validação e edição de horários');
  r = await j('POST', '/api/schedules', { petId: petA, hour: 99, minute: 0, amount: 100, days: dias }, auth);
  ok(r.status === 400, 'hora fora da faixa -> 400');
  r = await j('POST', '/api/schedules', { petId: petA, hour: 9, minute: 0, amount: 100, days: {} }, auth);
  ok(r.status === 400, 'nenhum dia da semana marcado -> 400');

  r = await j('GET', '/api/schedules', undefined, auth);
  const sid = r.data.data.find((s) => s.pet_name === 'Rex').id;
  r = await j('PUT', `/api/schedules/${sid}`, {
    hour: 9, minute: 30, amount: 50,
    monday: true, tuesday: false, wednesday: false, thursday: false, friday: false, saturday: false, sunday: false,
  }, auth);
  ok(r.data?.success, 'editar horário com dias no formato do modal');
  r = await j('GET', '/api/schedules', undefined, auth);
  const upd = r.data.data.find((s) => s.id === sid);
  ok(upd?.hour === 9 && upd?.minute === 30, 'hora e minuto atualizados');
  ok(upd?.monday === true && upd?.tuesday === false && upd?.sunday === false, 'dias da semana realmente atualizados');

  section('Registro de alimentação');
  r = await j('POST', '/api/feed/log', { device_id: 'PF_NAOEXISTE1', size: 'medium' });
  ok(r.status === 404 || r.status === 401, 'feed/log de dispositivo inexistente -> erro (não 200)');
  r = await j('POST', '/api/feed/log', { device_id: DEV_A, size: 'medium', trigger: 'scheduled', pet_name: 'Rex' }, { 'X-Device-Secret': secretA });
  ok(r.data?.success, 'feed/log válido -> 200');
  r = await j('GET', '/api/feed/history', undefined, auth);
  ok(r.data?.data?.length >= 1, 'alimentação aparece no histórico');
  r = await j('POST', '/api/feed/log', { device_id: DEV_A, size: 'small', pet_name: 'PetInexistente' }, { 'X-Device-Secret': secretA });
  ok(r.data?.success, 'feed/log com pet renomeado usa o pet do dispositivo');

  section('Comandos e tempo real');
  // Esvazia a fila: criar/editar horários já enfileirou comandos "sync".
  for (let i = 0; i < 12; i++) {
    const c = await j('GET', `/api/devices/${DEV_A}/commands`, undefined, { 'X-Device-Secret': secretA });
    if (!c.data?.command) break;
  }
  r = await j('POST', '/api/feed/now', { deviceId: devAId, petId: petA, amount: 100 }, auth);
  ok(r.data?.success, 'alimentar agora');
  r = await j('GET', `/api/devices/${DEV_A}/commands`, undefined, { 'X-Device-Secret': secretA });
  ok(r.data?.command === 'feed', 'ESP32 recebe o comando feed');
  ok(r.data?.steps === 12288, `comando feed traz steps padrão da dose média (12288, veio ${r.data?.steps})`);

  section('Calibração do giro do motor (1 porção)');
  r = await j('GET', `/api/devices/${DEV_A}/schedules`, undefined, { 'X-Device-Secret': secretA });
  ok(r.data?.portion_steps === 6144, 'schedules devolve portion_steps padrão (6144)');

  r = await j('PUT', `/api/devices/${devAId}/portion`, { portion_steps: 500 }, auth);
  ok(r.status === 400, 'portion_steps abaixo do mínimo -> 400');
  r = await j('PUT', `/api/devices/${devAId}/portion`, { portion_steps: 99999 }, auth);
  ok(r.status === 400, 'portion_steps acima do máximo -> 400');
  r = await j('PUT', `/api/devices/${devAId}/portion`, { portion_steps: 4096.5 }, auth);
  ok(r.status === 400, 'portion_steps não-inteiro -> 400');
  r = await j('PUT', `/api/devices/${devCId}/portion`, { portion_steps: 8192 }, auth);
  ok(r.status === 404, 'ajustar porção de dispositivo de outra conta -> 404');

  r = await j('PUT', `/api/devices/${devAId}/portion`, { portion_steps: 8192 }, auth);
  ok(r.data?.success && r.data?.data?.portion_steps === 8192 && r.data?.data?.portion_turns === 2, 'salva 1 porção = 8192 passos (2 voltas)');
  r = await j('GET', `/api/devices/${DEV_A}/commands`, undefined, { 'X-Device-Secret': secretA });
  ok(r.data?.command === 'sync', 'salvar porção enfileira sync para o ESP32');
  r = await j('GET', `/api/devices/${DEV_A}/schedules`, undefined, { 'X-Device-Secret': secretA });
  ok(r.data?.portion_steps === 8192, 'ESP32 recebe novo portion_steps (8192) no /schedules');

  r = await j('POST', '/api/feed/now', { deviceId: devAId, petId: petA, amount: 150 }, auth);
  ok(r.data?.success, 'alimentar dose grande após calibrar');
  r = await j('GET', `/api/devices/${DEV_A}/commands`, undefined, { 'X-Device-Secret': secretA });
  ok(r.data?.command === 'feed' && r.data?.size === 'large' && r.data?.steps === 24576, 'dose grande usa 3x o novo giro (24576 passos)');

  const histBeforeTest = (await j('GET', '/api/feed/history', undefined, auth)).data?.data?.length || 0;
  r = await j('POST', `/api/devices/${devAId}/test-portion`, { portion_steps: 100 }, auth);
  ok(r.status === 400, 'teste com passos fora da faixa -> 400');
  r = await j('POST', `/api/devices/${devCId}/test-portion`, { portion_steps: 4096 }, auth);
  ok(r.status === 404, 'teste em dispositivo de outra conta -> 404');
  r = await j('POST', `/api/devices/${devAId}/test-portion`, { portion_steps: 4096 }, auth);
  ok(r.data?.success && r.data?.data?.steps === 4096, 'testar 1 porção com override antes de salvar');
  r = await j('GET', `/api/devices/${DEV_A}/commands`, undefined, { 'X-Device-Secret': secretA });
  ok(r.data?.command === 'test_motor' && r.data?.steps === 4096, 'ESP32 recebe comando test_motor com 4096 passos');
  const histAfterTest = (await j('GET', '/api/feed/history', undefined, auth)).data?.data?.length || 0;
  ok(histAfterTest === histBeforeTest, 'teste de motor não suja o histórico de alimentação');

  r = await j('PUT', `/api/devices/${devAId}/portion`, { turns: 2.5 }, auth);
  ok(r.data?.success && r.data?.data?.portion_steps === 10240, 'aceita calibração em voltas (2.5 -> 10240 passos)');
  // Consome o sync pendente
  await j('GET', `/api/devices/${DEV_A}/commands`, undefined, { 'X-Device-Secret': secretA });

  section('Motor avançado: peso real (g), sentido invertido, torque e destravar');
  r = await j('PUT', `/api/devices/${devAId}/portion`, { portion_grams: 1 }, auth);
  ok(r.status === 400, 'portion_grams abaixo do mínimo -> 400');
  r = await j('PUT', `/api/devices/${devAId}/portion`, { motor_step_delay_us: 100 }, auth);
  ok(r.status === 400, 'motor_step_delay_us fora da faixa -> 400');
  r = await j('PUT', `/api/devices/${devAId}/portion`, { motor_reverse: 'sim' }, auth);
  ok(r.status === 400, 'motor_reverse não-booleano -> 400');

  r = await j('PUT', `/api/devices/${devAId}/portion`, {
    portion_steps: 8192,
    portion_grams: 30,
    motor_reverse: true,
    motor_step_delay_us: 2500,
  }, auth);
  ok(
    r.data?.success &&
      r.data?.data?.portion_grams === 30 &&
      r.data?.data?.motor_reverse === true &&
      r.data?.data?.motor_step_delay_us === 2500,
    'salva peso real (30g), sentido reverso e torque (2500us)'
  );
  // Consome o sync enfileirado
  await j('GET', `/api/devices/${DEV_A}/commands`, undefined, { 'X-Device-Secret': secretA });

  r = await j('GET', '/api/schedules', undefined, auth);
  const rescaledRex = r.data?.data?.find((s) => s.id === sid);
  ok(rescaledRex?.amount === 30, `horário pequeno existente reescalado para 30g (veio ${rescaledRex?.amount})`);

  r = await j('GET', `/api/devices/${DEV_A}/schedules`, undefined, { 'X-Device-Secret': secretA });
  ok(
    r.data?.motor_reverse === true &&
      r.data?.motor_step_delay_us === 2500 &&
      r.data?.data?.[0]?.size === 'small',
    'ESP32 recebe motor_reverse, motor_step_delay_us e mantém dose small no /schedules'
  );

  r = await j('POST', '/api/feed/now', { deviceId: devAId, petId: petA, amount: 60 }, auth);
  ok(r.data?.success, 'alimentar dose média calibrada (2x30g = 60g)');
  r = await j('GET', `/api/devices/${DEV_A}/commands`, undefined, { 'X-Device-Secret': secretA });
  ok(
    r.data?.command === 'feed' &&
      r.data?.size === 'medium' &&
      r.data?.steps === 16384 &&
      r.data?.reverse === true &&
      r.data?.step_delay_us === 2500,
    'feed leva size=medium, steps=16384, reverse=true e step_delay_us=2500'
  );

  r = await j('POST', '/api/feed/log', { device_id: DEV_A, size: 'large', trigger: 'scheduled', pet_name: 'Rex' }, { 'X-Device-Secret': secretA });
  ok(r.data?.success, 'feed/log com peso calibrado (30g/porção)');
  r = await j('GET', `/api/feed/history?pet_id=${petA}`, undefined, auth);
  ok(r.data?.data?.some((h) => h.amount === 90), 'histórico grava 90g reais para dose grande (3x30g)');

  const histBeforeUnjam = (await j('GET', '/api/feed/history', undefined, auth)).data?.data?.length || 0;
  r = await j('POST', `/api/devices/${devCId}/unjam`, undefined, auth);
  ok(r.status === 404, 'destravar dispositivo de outra conta -> 404');
  r = await j('POST', `/api/devices/${devAId}/unjam`, undefined, auth);
  ok(r.data?.success, 'destravar motor enfileira comando');
  r = await j('GET', `/api/devices/${DEV_A}/commands`, undefined, { 'X-Device-Secret': secretA });
  ok(r.data?.command === 'unjam' && r.data?.steps === 2048 && r.data?.step_delay_us === 2500, 'ESP32 recebe comando unjam');
  const histAfterUnjam = (await j('GET', '/api/feed/history', undefined, auth)).data?.data?.length || 0;
  ok(histAfterUnjam === histBeforeUnjam, 'destravar motor não entra no histórico');

  section('Calibração do sensor HC-SR04 e distância real');
  r = await j('PUT', `/api/devices/${devAId}/sensor`, { sensor_dist_full: 20, sensor_dist_empty: 21 }, auth);
  ok(r.status === 400, 'sensor com vazio < cheio + 3cm -> 400');
  r = await j('PUT', `/api/devices/${devCId}/sensor`, { sensor_dist_full: 5, sensor_dist_empty: 40 }, auth);
  ok(r.status === 404, 'calibrar sensor de outra conta -> 404');
  r = await j('PUT', `/api/devices/${devAId}/sensor`, { sensor_dist_full: 5, sensor_dist_empty: 42 }, auth);
  ok(r.data?.success && r.data?.data?.sensor_dist_full === 5 && r.data?.data?.sensor_dist_empty === 42, 'salva distâncias do sensor (5–42 cm)');
  r = await j('GET', `/api/devices/${DEV_A}/schedules`, undefined, { 'X-Device-Secret': secretA });
  ok(r.data?.sensor_dist_full === 5 && r.data?.sensor_dist_empty === 42, 'ESP32 recebe sensor_dist_full/empty no /schedules');
  // Consome sync + check_level enfileirados pela calibração do sensor
  const c1 = await j('GET', `/api/devices/${DEV_A}/commands`, undefined, { 'X-Device-Secret': secretA });
  const c2 = await j('GET', `/api/devices/${DEV_A}/commands`, undefined, { 'X-Device-Secret': secretA });
  ok(c1.data?.command === 'sync' && c2.data?.command === 'check_level', 'calibrar sensor enfileira sync seguido de check_level');

  r = await j('POST', `/api/devices/${DEV_A}/status`, { food_level: 65, distance_cm: 18.46, mode: 'active' }, { 'X-Device-Secret': secretA });
  ok(r.data?.success, 'status com distance_cm válido');
  r = await j('GET', `/api/devices/${DEV_A}/status`, undefined, auth);
  ok(r.data?.data?.distance_cm === 18.5, `distance_cm retornado arredondado (18.5, veio ${r.data?.data?.distance_cm})`);

  section('Filtros reais do histórico, pausar todos e limpeza de órfãos');
  r = await j('POST', '/api/feed/now', { deviceId: devBId, petId: petB, amount: 50 }, auth);
  ok(r.data?.success, 'alimenta pet B para testar filtros');
  r = await j('GET', `/api/feed/history?pet_id=${petB}&days=7`, undefined, auth);
  ok(r.data?.data?.length >= 1 && r.data.data.every((h) => h.pet_id === petB), 'filtro pet_id devolve apenas registros do pet B');
  r = await j('GET', `/api/feed/history?device_id=${devAId}&days=7`, undefined, auth);
  ok(r.data?.data?.length >= 1 && r.data.data.every((h) => h.device_id === DEV_A), 'filtro device_id devolve apenas registros do dispositivo A');

  r = await j('PUT', '/api/schedules/bulk-active', { active: false }, auth);
  ok(r.data?.success, 'pausar todos os horários');
  r = await j('GET', `/api/devices/${DEV_A}/schedules`, undefined, { 'X-Device-Secret': secretA });
  ok((r.data?.data || []).length === 0, 'ESP32 recebe 0 horários ativos quando todos estão pausados');
  r = await j('PUT', '/api/schedules/bulk-active', { active: true }, auth);
  ok(r.data?.success, 'reativar todos os horários');
  r = await j('GET', `/api/devices/${DEV_A}/schedules`, undefined, { 'X-Device-Secret': secretA });
  ok((r.data?.data || []).length === 1, 'ESP32 volta a receber horário ativo após reativar');

  // Limpeza de horários órfãos ao excluir pet
  r = await j('POST', '/api/pets', { deviceId: devBId, name: 'TempPet', type: 'bird', compartment: 2, dailyAmount: 30 }, auth);
  const tempPetId = r.data?.data?.id;
  r = await j('POST', '/api/schedules', { petId: tempPetId, hour: 11, minute: 15, amount: 50, days: dias }, auth);
  const tempSchedId = r.data?.data?.id;
  r = await j('DELETE', `/api/pets/${tempPetId}`, undefined, auth);
  ok(r.data?.success, 'excluir pet temporário');
  r = await j('GET', '/api/schedules', undefined, auth);
  ok(!r.data?.data?.some((s) => s.id === tempSchedId), 'horário órfão do pet excluído foi removido automaticamente');

  r = await j('POST', `/api/devices/${devAId}/restart`, undefined, auth);
  ok(r.data?.success, 'reiniciar enfileira comando');
  let gotRestart = false;
  for (let i = 0; i < 8 && !gotRestart; i++) {
    const c = await j('GET', `/api/devices/${DEV_A}/commands`, undefined, { 'X-Device-Secret': secretA });
    if (c.data?.command === 'restart') gotRestart = true;
  }
  ok(gotRestart, 'ESP32 recebe o comando restart');

  await new Promise((resolve) => {
    const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws');
    const timer = setTimeout(() => { ok(false, 'WebSocket (timeout)'); try { ws.close(); } catch {} resolve(); }, 8000);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'authenticate', token })));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === 'authenticated') {
        ok(true, 'WebSocket autentica');
        j('POST', `/api/devices/${DEV_A}/status`, { food_level: 77, mode: 'active' }, { 'X-Device-Secret': secretA });
      } else if (msg.type === 'device_status') {
        ok(msg.data.food_level === 77, 'WebSocket entrega device_status em tempo real');
        clearTimeout(timer); ws.close(); resolve();
      }
    });
    ws.on('error', () => { ok(false, 'WebSocket: erro de conexão'); clearTimeout(timer); resolve(); });
  });

  section('Dados do dispositivo são sanitizados');
  r = await j('POST', `/api/devices/${DEV_A}/status`,
    { food_level: 999, rssi: 'abc', ip: '"><script>alert(1)</script>', mode: 'ativo!!' },
    { 'X-Device-Secret': secretA });
  ok(r.data?.success, 'status com valores absurdos é aceito');
  r = await j('GET', `/api/devices/${DEV_A}/status`, undefined, auth);
  ok(r.data?.data?.food_level === 100, 'food_level fora da faixa é limitado a 0-100');
  ok(r.data?.data?.ip === null, 'ip em formato inválido é descartado');
  ok(r.data?.data?.mode === 'unknown', 'mode em formato inválido vira "unknown"');

  section('Estatísticas e exportação CSV do histórico');
  r = await j('GET', '/api/feed/stats?days=7', undefined, auth);
  ok(r.status === 200 && r.data?.success, 'GET /api/feed/stats retorna 200');
  ok(Array.isArray(r.data?.data?.daily) && r.data.data.daily.length === 7, 'stats retorna série contínua de 7 dias');
  ok(Number(r.data?.data?.total_feedings) >= 1 && Number(r.data?.data?.total_grams) > 0, 'stats contabiliza alimentações reais');

  const csvRes = await fetch(BASE + '/api/feed/history.csv?days=7', { headers: auth });
  const csvText = await csvRes.text();
  ok(csvRes.status === 200, 'GET /api/feed/history.csv retorna 200');
  ok((csvRes.headers.get('content-type') || '').includes('text/csv'), 'Content-Type é text/csv');
  ok(csvText.includes('Data/Hora (ISO),Pet,Dispositivo,Quantidade (g),Origem'), 'CSV contém cabeçalho esperado');
  ok(csvText.split(/\r?\n/).filter(Boolean).length >= 2, 'CSV contém registros reais de alimentação');

  section('Capacidade do pote, dieta ±10% e alertas externos (anti-SSRF)');
  r = await j('PUT', `/api/devices/${devAId}/sensor`, {
    sensor_dist_full: 5,
    sensor_dist_empty: 42,
    tank_capacity_grams: 2400,
  }, auth);
  ok(r.status === 200 && r.data?.data?.tank_capacity_grams === 2400, 'salva tank_capacity_grams no sensor');
  r = await j('GET', '/api/devices', undefined, auth);
  const devAfterCap = (r.data?.data || []).find(d => d.id === devAId);
  ok(devAfterCap?.tank_capacity_grams === 2400, 'GET /api/devices retorna tank_capacity_grams calibrado');

  r = await j('POST', '/api/schedules/scale', { factor: 1.1 }, auth);
  ok(r.status === 200 && r.data?.success && r.data.updated >= 1, 'POST /api/schedules/scale (+10%) atualiza horários');
  r = await j('POST', '/api/schedules/scale', { factor: 5 }, auth);
  ok(r.status === 400, 'fator de escala absurdo -> 400');

  r = await j('PUT', '/api/alerts/settings', { webhook_url: 'http://127.0.0.1:3000/internal' }, auth);
  ok(r.status === 400, 'alerta webhook loopback bloqueado por anti-SSRF -> 400');
  r = await j('PUT', '/api/alerts/settings', { webhook_url: 'http://169.254.169.254/latest/meta-data/' }, auth);
  ok(r.status === 400, 'alerta webhook metadata cloud bloqueado por anti-SSRF -> 400');
  r = await j('PUT', '/api/alerts/settings', {
    webhook_url: 'https://hooks.example.com/petfeeder',
    telegram_bot_token: '123456789:AABBCCDDEEFFGGHHIIJJKKLLMMNNOOPPQQR',
    telegram_chat_id: '987654321',
    low_food_threshold: 25,
  }, auth);
  ok(r.status === 200 && r.data?.data?.has_telegram_token === true, 'salva alerta webhook + Telegram válido');
  r = await j('GET', '/api/alerts/settings', undefined, auth);
  ok(
    r.status === 200 &&
      r.data?.data?.has_telegram_token === true &&
      r.data?.data?.telegram_bot_token === undefined &&
      r.data?.data?.low_food_threshold === 25,
    'GET /api/alerts/settings mascara token e retorna threshold salvo'
  );

  section('Cabeçalhos de segurança');
  const headRes = await fetch(BASE + '/health');
  const csp = headRes.headers.get('content-security-policy');
  ok(!!csp, 'Content-Security-Policy presente');
  ok(csp?.includes("connect-src 'self'"), "CSP restringe connect-src a 'self' (bloqueia exfiltração de token)");
  ok(csp?.includes("object-src 'none'"), "CSP define object-src 'none'");

  section('Sessão');
  r = await j('POST', '/api/auth/refresh', { refreshToken });
  ok(r.data?.success, 'refresh funciona antes do logout');

  r = await j('POST', '/api/auth/logout', undefined, auth);
  ok(r.data?.success, 'logout');
  r = await j('GET', '/api/auth/me', undefined, auth);
  ok(r.status === 401, 'access token revogado após logout');
  r = await j('POST', '/api/auth/refresh', { refreshToken });
  ok(r.status === 401, 'refresh token TAMBÉM revogado após logout');

  console.log(`\n${fail === 0 ? '✅' : '❌'} RESULTADO: ${pass} passaram, ${fail} falharam\n`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('\n❌ Erro inesperado nos testes:', e);
  process.exit(1);
});
