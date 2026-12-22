/*
 * PETFEEDER ESP32 - WIFI SETUP + MODO ECONOMIA CONTROLAVEL
 *
 * FUNCIONALIDADES:
 * - Configura WiFi + Email pelo celular (captive portal)
 * - Auto-registra no servidor usando email
 * - SEM horarios = fica acordado (polling 30s)
 * - COM horarios + Economia ON = ativa Deep Sleep economico
 * - COM horarios + Economia OFF = fica acordado (recebe comandos instantaneos)
 * - Funciona offline apos configurado
 * - Toggle de Modo Economia controlavel pelo site!
 *
 * FLUXO:
 * 1. Liga -> Cria rede "PetFeeder-Setup" (senha: 12345678)
 * 2. Configura WiFi + Email
 * 3. Registra automaticamente na conta
 * 4. Aguarda configuracao de horarios no site
 * 5. Quando tiver horarios:
 *    - Se Modo Economia ATIVADO -> Deep Sleep (economiza bateria)
 *    - Se Modo Economia DESATIVADO -> Fica acordado (comandos instantaneos)
 *
 * PINOS:
 * Motor: GPIO 16, 17, 18, 19 (28BYJ-48)
 * Sensor: TRIG=26, ECHO=25 (HC-SR04)
 * LED: GPIO 2
 * Botao Reset: GPIO 0 (BOOT)
 */

#include <WiFi.h>
#include <WebServer.h>
#include <DNSServer.h>
#include <Preferences.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <ArduinoJson.h>
#include <time.h>
#include <esp_sleep.h>

// ==================== CONFIGURACOES ====================

const char* AP_SSID = "PetFeeder-Setup";
const char* AP_PASS = "12345678";
String serverUrl = "https://telegram-petfeeder.pbzgje.easypanel.host";

// Pinos do Motor 28BYJ-48
#define MOTOR_IN1 16
#define MOTOR_IN2 17
#define MOTOR_IN3 18
#define MOTOR_IN4 19

// Pinos do Sensor HC-SR04
#define TRIG_PIN 26
#define ECHO_PIN 25

// LED e Botao
#define LED_PIN 2
#define RESET_PIN 0

// Intervalos
#define POLL_INTERVAL_MS 30000           // 30s quando aguardando config
#define COMMAND_POLL_INTERVAL_MS 5000    // 5s para verificar comandos no modo ativo
#define SYNC_INTERVAL_HOURS 6            // Sync a cada 6h
#define STATUS_INTERVAL_MS 300000        // Status a cada 5min

// Motor 28BYJ-48 em half-step (8 passos/ciclo): 4096 passos = 1 volta completa (360 graus)
#define STEPS_PER_REV 4096
#define DEFAULT_PORTION_STEPS 6144   // 1,5 voltas (padrao original)
#define MIN_PORTION_STEPS 1024       // 0,25 volta
#define MAX_PORTION_STEPS 20480      // 5 voltas
#define MAX_SINGLE_DISPENSE_STEPS (MAX_PORTION_STEPS * 3)

// Velocidade / torque do motor (maior delay = gira mais devagar com mais torque)
#define DEFAULT_MOTOR_DELAY_US 1200  // Rapido (padrao)
#define MIN_MOTOR_DELAY_US 900
#define MAX_MOTOR_DELAY_US 4000
#define DEFAULT_UNJAM_STEPS 2048     // Meia volta re + meia volta frente

// Faixa segura para calibracao do sensor HC-SR04 (cm)
#define DEFAULT_SENSOR_DIST_FULL 3
#define DEFAULT_SENSOR_DIST_EMPTY 30
#define MIN_SENSOR_DIST_CM 2
#define MAX_SENSOR_DIST_CM 200

const int stepSequence[8][4] = {
  {1, 0, 0, 0}, {1, 1, 0, 0}, {0, 1, 0, 0}, {0, 1, 1, 0},
  {0, 0, 1, 0}, {0, 0, 1, 1}, {0, 0, 0, 1}, {1, 0, 0, 1}
};

// ==================== VARIAVEIS GLOBAIS ====================

Preferences preferences;
WebServer webServer(80);
DNSServer dnsServer;
WiFiClientSecure httpsClient;

String savedSSID = "";
String savedPassword = "";
String deviceId = "";
String userEmail = "";
String deviceSecret = "";  // Segredo emitido pelo servidor no registro (autentica as chamadas)

bool configMode = false;
bool wifiConnected = false;
bool waitingForSchedules = false;  // Aguardando config de horarios
bool powerSaveEnabled = false;     // Modo economia DESATIVADO por padrao (fica acordado)
bool activeMode = false;           // Modo ativo (polling continuo)
int currentStep = 0;
int portionSteps = DEFAULT_PORTION_STEPS;      // Passos de 1 porcao (P=1x, M=2x, G=3x), salvo na NVS
bool motorReverse = false;                     // Inverte o sentido de giro do motor
int motorStepDelayUs = DEFAULT_MOTOR_DELAY_US; // Delay entre passos em us (mais alto = mais torque)
int sensorDistFull = DEFAULT_SENSOR_DIST_FULL;   // Distancia do sensor com reservatorio CHEIO (cm)
int sensorDistEmpty = DEFAULT_SENSOR_DIST_EMPTY; // Distancia do sensor com reservatorio VAZIO (cm)

// Contadores RTC (sobrevivem ao Deep Sleep)
RTC_DATA_ATTR int bootCount = 0;
RTC_DATA_ATTR bool deviceRegistered = false;
RTC_DATA_ATTR int lastExecutionDay = -1;        // Dia do mês da última execução

// Trava anti-reexecução do dia.
// Guarda o ID do horário (vindo do servidor), NAO hora*60+minuto: dois pets
// podem ter horários no MESMO minuto e um não pode anular o outro.
// O mesmo limite vale para o array e para o contador — quando enche, o mais
// antigo é descartado; a trava NUNCA pode simplesmente parar de marcar.
#define MAX_EXECUTED_SCHEDULES 40
RTC_DATA_ATTR uint16_t executedIds[MAX_EXECUTED_SCHEDULES];  // IDs já executados hoje
RTC_DATA_ATTR uint8_t executedCount = 0;                     // Quantos foram executados hoje

// Tempo offline (sobrevive ao Deep Sleep)
RTC_DATA_ATTR time_t lastSyncedTime = 0;       // Última hora sincronizada (epoch)
RTC_DATA_ATTR uint32_t lastSleepDuration = 0;  // Duração do último sono (segundos)
RTC_DATA_ATTR bool timeWasSynced = false;      // Se já sincronizou pelo menos uma vez

// Para modo ativo: rastreia tempo desde último sync usando millis()
unsigned long lastSyncMillis = 0;              // millis() quando sincronizou NTP

// Configuração de fallback (modo ativo verifica a cada 1 min, então 3 min é suficiente)
#define FALLBACK_WINDOW_MINUTES 3  // Executa horários perdidos nos últimos 3 min

// ==================== FILA DE ALIMENTACOES OFFLINE ====================
// Guarda alimentações feitas offline para enviar quando reconectar
#define MAX_PENDING_FEEDS 10

struct PendingFeed {
  time_t timestamp;      // Quando foi executada (epoch)
  uint8_t doseSize;      // 1=small, 2=medium, 3=large
  char petName[32];      // Nome do pet
  char trigger[16];      // Tipo de trigger (scheduled, button, etc)
  bool valid;            // Se este slot está em uso
};
PendingFeed pendingFeeds[MAX_PENDING_FEEDS];
int pendingFeedCount = 0;

struct Schedule {
  uint16_t id;   // ID do horário no servidor (chave da trava anti-reexecução)
  int hour;
  int minute;
  int doseSize;
  bool active;
  uint8_t days;  // Bitmask: bit0=Dom, bit1=Seg, ..., bit6=Sab
  char petName[32];  // Nome do pet
};
Schedule schedules[40];  // Aumentado de 10 para 40 horarios
int scheduleCount = 0;

unsigned long lastPollTime = 0;
unsigned long lastStatusTime = 0;

// ==================== PROTOTIPOS ====================

void handleTimerWakeup();
void handleNormalBoot();
void startConfigMode();
void startWaitingMode();
void scheduleNextWakeup();
void goToSleep(uint32_t seconds);
bool estimateOfflineTime(struct tm* timeinfo);
void checkScheduledFeeding();
bool fetchSchedules();
void sendStatus();
void registerDevice();
void checkCommands();
void sendFeedingLog(int doseSize, const char* petName = nullptr, const char* trigger = "scheduled");
int clampPortionSteps(int steps);
int clampMotorDelayUs(int delayUs);
void normalizeSensorConfig();
void rotateMotorSteps(int steps, bool reverse, int delayUs);
void rotateMotorSteps(int steps);
void unjamMotor(int steps, int delayUs);
void dispense(int doseSize);
float readFoodLevel();
void handleRoot();
void handleScan();
void handleSave();
void handleFeed();
void handleLocalStatus();
void checkResetButton();
void loadConfig();
void saveConfig(String ssid, String password, String email);
void saveSchedulesToFlash();
void clearConfig();
bool connectWiFi();
void savePendingFeedsToFlash();
void loadPendingFeedsFromFlash();
void addPendingFeed(int doseSize, const char* petName, const char* trigger = "scheduled");
void sendPendingFeeds();
void saveTimeToFlash();
void loadTimeFromFlash();
void saveExecutedToFlash();
void loadExecutedFromFlash();
bool wasScheduleExecutedToday(uint16_t scheduleId);
void markScheduleExecuted(uint16_t scheduleId);
void setStep(int a, int b, int c, int d);
void stopMotor();
void setupPins();

// ==================== SINCRONIZACAO NTP ====================

bool syncTime() {
  Serial.println("[NTP] Sincronizando horario (GMT-3 Brasilia)...");

  // Configura NTP com GMT-3 (Brasília)
  configTime(-3 * 3600, 0, "pool.ntp.org", "time.google.com", "time.windows.com");

  // Aguarda sincronização (até 10 segundos)
  struct tm timeinfo;
  int attempts = 0;
  while (!getLocalTime(&timeinfo) && attempts < 20) {
    delay(500);
    Serial.print(".");
    attempts++;
  }
  Serial.println();

  if (getLocalTime(&timeinfo)) {
    Serial.printf("[NTP] Hora atual: %02d:%02d:%02d\n",
                  timeinfo.tm_hour, timeinfo.tm_min, timeinfo.tm_sec);
    Serial.printf("[NTP] Data: %02d/%02d/%04d (dia da semana: %d)\n",
                  timeinfo.tm_mday, timeinfo.tm_mon + 1, timeinfo.tm_year + 1900, timeinfo.tm_wday);

    // Salva tempo sincronizado para uso offline (RTC + Flash)
    time(&lastSyncedTime);
    timeWasSynced = true;
    lastSyncMillis = millis();  // Marca quando sincronizou (para modo ativo)
    saveTimeToFlash();  // Salva na flash para sobreviver power cycle
    Serial.printf("[NTP] Tempo salvo para modo offline: %ld (millis=%lu)\n", lastSyncedTime, lastSyncMillis);

    return true;
  } else {
    Serial.println("[NTP] FALHA na sincronizacao!");
    return false;
  }
}

// ==================== DEVICE ID ====================

String getDeviceId() {
  uint64_t chipId = ESP.getEfuseMac();
  char id[18];
  sprintf(id, "PF_%02X%02X%02X",
    (uint8_t)(chipId >> 24),
    (uint8_t)(chipId >> 32),
    (uint8_t)(chipId >> 40));
  return String(id);
}

// ==================== FUNCOES DO MOTOR ====================

void setStep(int a, int b, int c, int d) {
  digitalWrite(MOTOR_IN1, a);
  digitalWrite(MOTOR_IN2, b);
  digitalWrite(MOTOR_IN3, c);
  digitalWrite(MOTOR_IN4, d);
}

void stopMotor() {
  digitalWrite(MOTOR_IN1, LOW);
  digitalWrite(MOTOR_IN2, LOW);
  digitalWrite(MOTOR_IN3, LOW);
  digitalWrite(MOTOR_IN4, LOW);
  digitalWrite(LED_PIN, LOW);
}

int clampPortionSteps(int steps) {
  if (steps < MIN_PORTION_STEPS) return MIN_PORTION_STEPS;
  if (steps > MAX_PORTION_STEPS) return MAX_PORTION_STEPS;
  return steps;
}

int clampMotorDelayUs(int delayUs) {
  if (delayUs < MIN_MOTOR_DELAY_US) return MIN_MOTOR_DELAY_US;
  if (delayUs > MAX_MOTOR_DELAY_US) return MAX_MOTOR_DELAY_US;
  return delayUs;
}

void normalizeSensorConfig() {
  if (sensorDistFull < MIN_SENSOR_DIST_CM) sensorDistFull = MIN_SENSOR_DIST_CM;
  if (sensorDistFull > MAX_SENSOR_DIST_CM - 3) sensorDistFull = MAX_SENSOR_DIST_CM - 3;
  if (sensorDistEmpty > MAX_SENSOR_DIST_CM) sensorDistEmpty = MAX_SENSOR_DIST_CM;
  if (sensorDistEmpty < sensorDistFull + 3) {
    sensorDistEmpty = sensorDistFull + 3;
    if (sensorDistEmpty > MAX_SENSOR_DIST_CM) {
      sensorDistFull = DEFAULT_SENSOR_DIST_FULL;
      sensorDistEmpty = DEFAULT_SENSOR_DIST_EMPTY;
    }
  }
}

void rotateMotorSteps(int steps, bool reverse, int delayUs) {
  if (steps < 1) return;
  if (steps > MAX_SINGLE_DISPENSE_STEPS) steps = MAX_SINGLE_DISPENSE_STEPS;
  int safeDelay = clampMotorDelayUs(delayUs);

  Serial.printf("[MOTOR] Girando %d passos (%.2f voltas, sentido=%s, delay=%dus)...\n",
                steps, (float)steps / STEPS_PER_REV, reverse ? "REVERSO" : "NORMAL", safeDelay);
  digitalWrite(LED_PIN, HIGH);

  for (int i = 0; i < steps; i++) {
    setStep(stepSequence[currentStep][0],
            stepSequence[currentStep][1],
            stepSequence[currentStep][2],
            stepSequence[currentStep][3]);
    currentStep = reverse ? ((currentStep + 7) % 8) : ((currentStep + 1) % 8);
    delayMicroseconds(safeDelay);
    // Cede CPU periodicamente para manter WiFi/WDT estaveis em giros longos
    if ((i & 0xFF) == 0) {
      yield();
    }
  }

  stopMotor();
  Serial.println("[OK] Movimento do motor concluido!");
  delay(500);
}

void rotateMotorSteps(int steps) {
  rotateMotorSteps(steps, motorReverse, motorStepDelayUs);
}

void unjamMotor(int steps, int delayUs) {
  if (steps < 512) steps = 512;
  if (steps > 4096) steps = 4096;
  int safeDelay = clampMotorDelayUs(delayUs);
  Serial.printf("[MOTOR] Destravando (vai-e-vem %d passos cada lado, delay=%dus)...\n", steps, safeDelay);
  // Gira primeiro no sentido oposto ao normal para aliviar o travamento, depois volta
  rotateMotorSteps(steps, !motorReverse, safeDelay);
  delay(300);
  rotateMotorSteps(steps, motorReverse, safeDelay);
  Serial.println("[OK] Destravamento concluido!");
}

void dispense(int doseSize) {
  int multiplier = (doseSize == 1) ? 1 : (doseSize == 3) ? 3 : 2;
  int baseSteps = clampPortionSteps(portionSteps);
  int steps = baseSteps * multiplier;

  Serial.printf("[MOTOR] Dispensando dose %d (%dx %d = %d passos)...\n",
                doseSize, multiplier, baseSteps, steps);
  rotateMotorSteps(steps, motorReverse, motorStepDelayUs);
  Serial.println("[OK] Alimentacao concluida!");
}

// ==================== SENSOR HC-SR04 MELHORADO ====================
// Baseado em: github.com/harshkzz/ESP32-HCSRO4-SERIAL-MONITOR
//             github.com/ashus3868/ESP32-HCSR04
//
// Melhorias:
// - Múltiplas leituras com filtro de mediana (remove ruído)
// - Descarta outliers (leituras muito diferentes)
// - Delay entre leituras para estabilização
// - Compensação de temperatura (velocidade do som)
// - Suavização com média móvel

// Configuração de amostragem do sensor HC-SR04
// (sensorDistFull e sensorDistEmpty sao ajustaveis pelo app e salvos na NVS)
#define SENSOR_NUM_SAMPLES 5     // Número de leituras para mediana
#define SENSOR_SAMPLE_DELAY 60   // Delay entre leituras (ms)

// Se seu sensor tem 3 pinos (S/V/G), descomente:
// #define SENSOR_3_PINOS

// Última leitura válida (sobrevive ao Deep Sleep)
RTC_DATA_ATTR float lastValidLevel = -1;
RTC_DATA_ATTR float lastValidDistanceCm = -1;

// Função para ordenar array (bubble sort simples)
void sortArray(long arr[], int n) {
  for (int i = 0; i < n - 1; i++) {
    for (int j = 0; j < n - i - 1; j++) {
      if (arr[j] > arr[j + 1]) {
        long temp = arr[j];
        arr[j] = arr[j + 1];
        arr[j + 1] = temp;
      }
    }
  }
}

// Leitura única do sensor
long readSensorOnce() {
  long duration = 0;

#ifdef SENSOR_3_PINOS
  // Sensor de 3 pinos: mesmo pino para TRIG e ECHO
  pinMode(ECHO_PIN, OUTPUT);
  digitalWrite(ECHO_PIN, LOW);
  delayMicroseconds(2);
  digitalWrite(ECHO_PIN, HIGH);
  delayMicroseconds(10);
  digitalWrite(ECHO_PIN, LOW);
  pinMode(ECHO_PIN, INPUT);
  duration = pulseIn(ECHO_PIN, HIGH, 30000);
#else
  // HC-SR04 padrão (4 pinos)
  // Garante TRIG baixo antes do pulso
  digitalWrite(TRIG_PIN, LOW);
  delayMicroseconds(5);

  // Pulso de 10us no TRIG
  digitalWrite(TRIG_PIN, HIGH);
  delayMicroseconds(10);
  digitalWrite(TRIG_PIN, LOW);

  // Lê duração do ECHO (timeout 30ms = ~5m max)
  duration = pulseIn(ECHO_PIN, HIGH, 30000);
#endif

  return duration;
}

// Leitura com múltiplas amostras e filtro de mediana
float readFoodLevel() {
  long samples[SENSOR_NUM_SAMPLES];
  int validSamples = 0;

  Serial.println("[SENSOR] Lendo HC-SR04...");

  // Coleta múltiplas amostras
  for (int i = 0; i < SENSOR_NUM_SAMPLES; i++) {
    long duration = readSensorOnce();

    if (duration > 0) {
      samples[validSamples] = duration;
      validSamples++;
      Serial.printf("  Amostra %d: %ld us\n", i + 1, duration);
    } else {
      Serial.printf("  Amostra %d: TIMEOUT\n", i + 1);
    }

    delay(SENSOR_SAMPLE_DELAY);
  }

  // Verifica se teve leituras válidas suficientes
  if (validSamples < 2) {
    Serial.println("[SENSOR] ERRO: Sensor nao respondeu!");
    Serial.println("         Verifique conexoes:");
    Serial.println("         - VCC do sensor -> 5V do ESP32");
    Serial.println("         - GND do sensor -> GND do ESP32");
    Serial.println("         - TRIG -> GPIO 26");
    Serial.println("         - ECHO -> GPIO 25");
    Serial.println("         Nota: HC-SR04 precisa de 5V, nao funciona com 3.3V!");

    // Retorna última leitura válida se existir
    if (lastValidLevel >= 0) {
      Serial.printf("[SENSOR] Usando ultima leitura: %.0f%%\n", lastValidLevel);
      return lastValidLevel;
    }

    // Se nunca teve leitura válida, retorna 50% (valor neutro)
    Serial.println("[SENSOR] Sem leitura anterior, assumindo 50%");
    return 50;
  }

  // Ordena para pegar mediana
  sortArray(samples, validSamples);

  // Pega a mediana (valor do meio)
  long medianDuration = samples[validSamples / 2];

  // Calcula distância
  // Velocidade do som: ~343 m/s a 20°C = 0.0343 cm/us
  // Ida e volta, então divide por 2
  float distance = medianDuration * 0.0343 / 2.0;

  Serial.printf("[SENSOR] Mediana: %ld us = %.1f cm\n", medianDuration, distance);

  // Valida distância (sensor tem range de 2-400cm)
  if (distance < 2 || distance > 400) {
    Serial.println("[SENSOR] Distancia fora do range (2-400cm)");
    if (lastValidLevel >= 0) {
      return lastValidLevel;
    }
    return -1;
  }

  // Calcula nível percentual usando as distancias calibradas (cheio/vazio em cm)
  normalizeSensorConfig();
  float level;
  if (distance <= sensorDistFull) {
    level = 100;
  } else if (distance >= sensorDistEmpty) {
    level = 0;
  } else {
    // Mapeia distância para porcentagem
    level = 100.0 * (sensorDistEmpty - distance) / (sensorDistEmpty - sensorDistFull);
  }

  // Limita entre 0 e 100
  level = constrain(level, 0, 100);

  // Armazena última leitura válida (sem suavização - mediana já remove ruído)
  lastValidLevel = level;
  lastValidDistanceCm = distance;

  Serial.printf("[SENSOR] Nivel: %.0f%% (dist=%.1fcm, cheio=%dcm, vazio=%dcm)\n",
                level, distance, sensorDistFull, sensorDistEmpty);

  return level;
}

// ==================== CONFIGURACAO PERSISTENTE ====================

void loadConfig() {
  preferences.begin("petfeeder", false);
  savedSSID = preferences.getString("ssid", "");
  savedPassword = preferences.getString("password", "");
  deviceId = getDeviceId();
  userEmail = preferences.getString("email", "");
  deviceSecret = preferences.getString("dsecret", "");
  scheduleCount = preferences.getInt("schedCount", 0);
  powerSaveEnabled = preferences.getBool("powerSave", false);  // Carrega config de economia
  portionSteps = clampPortionSteps(preferences.getInt("portionSteps", DEFAULT_PORTION_STEPS));
  motorReverse = preferences.getBool("motorRev", false);
  motorStepDelayUs = clampMotorDelayUs(preferences.getInt("motorDelay", DEFAULT_MOTOR_DELAY_US));
  sensorDistFull = preferences.getInt("sensFull", DEFAULT_SENSOR_DIST_FULL);
  sensorDistEmpty = preferences.getInt("sensEmpty", DEFAULT_SENSOR_DIST_EMPTY);
  normalizeSensorConfig();

  // Carrega horarios da flash
  for (int i = 0; i < scheduleCount && i < 40; i++) {
    String key = "s" + String(i);
    schedules[i].hour = preferences.getInt((key + "h").c_str(), 0);
    schedules[i].minute = preferences.getInt((key + "m").c_str(), 0);
    schedules[i].doseSize = preferences.getInt((key + "d").c_str(), 2);
    schedules[i].active = preferences.getBool((key + "a").c_str(), true);
    schedules[i].days = preferences.getUChar((key + "w").c_str(), 0x7F);  // Todos os dias
    // ID do horário (fallback para hora*60+min em bancos gravados antes disso)
    schedules[i].id = preferences.getUShort((key + "i").c_str(),
                                            (uint16_t)(schedules[i].hour * 60 + schedules[i].minute));
    String petName = preferences.getString((key + "p").c_str(), "Pet");
    strncpy(schedules[i].petName, petName.c_str(), 31);
    schedules[i].petName[31] = '\0';
  }

  // Carrega tempo salvo, alimentacoes pendentes e a trava de execucoes do dia
  loadTimeFromFlash();
  loadPendingFeedsFromFlash();
  loadExecutedFromFlash();

  Serial.println("\n[CONFIG] Carregado:");
  Serial.printf("  SSID: %s\n", savedSSID.length() > 0 ? savedSSID.c_str() : "(vazio)");
  Serial.printf("  Email: %s\n", userEmail.length() > 0 ? userEmail.c_str() : "(vazio)");
  Serial.printf("  Device: %s\n", deviceId.c_str());
  Serial.printf("  Horarios: %d\n", scheduleCount);
  Serial.printf("  Economia: %s\n", powerSaveEnabled ? "ON (Deep Sleep)" : "OFF (Polling)");
  Serial.printf("  Porcao base: %d passos (%.2f voltas)\n",
                portionSteps, (float)portionSteps / STEPS_PER_REV);
  Serial.printf("  Motor: sentido=%s, delay=%dus\n",
                motorReverse ? "REVERSO" : "NORMAL", motorStepDelayUs);
  Serial.printf("  Sensor HC-SR04: cheio=%dcm, vazio=%dcm\n", sensorDistFull, sensorDistEmpty);
  Serial.printf("  Pendentes: %d alimentacoes offline\n", pendingFeedCount);
}

void saveConfig(String ssid, String password, String email) {
  preferences.putString("ssid", ssid);
  preferences.putString("password", password);
  preferences.putString("email", email);
  savedSSID = ssid;
  savedPassword = password;
  userEmail = email;
  deviceId = getDeviceId();
  deviceRegistered = false;  // Precisa registrar novamente
  Serial.println("[CONFIG] Salvo!");
}

void saveSchedulesToFlash() {
  normalizeSensorConfig();
  preferences.putInt("schedCount", scheduleCount);
  preferences.putBool("powerSave", powerSaveEnabled);  // Salva config de economia
  preferences.putInt("portionSteps", clampPortionSteps(portionSteps));
  preferences.putBool("motorRev", motorReverse);
  preferences.putInt("motorDelay", clampMotorDelayUs(motorStepDelayUs));
  preferences.putInt("sensFull", sensorDistFull);
  preferences.putInt("sensEmpty", sensorDistEmpty);
  for (int i = 0; i < scheduleCount && i < 40; i++) {
    String key = "s" + String(i);
    preferences.putInt((key + "h").c_str(), schedules[i].hour);
    preferences.putInt((key + "m").c_str(), schedules[i].minute);
    preferences.putInt((key + "d").c_str(), schedules[i].doseSize);
    preferences.putBool((key + "a").c_str(), schedules[i].active);
    preferences.putUChar((key + "w").c_str(), schedules[i].days);
    preferences.putUShort((key + "i").c_str(), schedules[i].id);       // ID (chave da trava)
    preferences.putString((key + "p").c_str(), schedules[i].petName);  // Salva nome do pet
  }
  Serial.printf("[CONFIG] %d horarios salvos na flash (powerSave=%s, portion=%d, rev=%d, delay=%d, sensor=%d-%dcm)\n",
                scheduleCount, powerSaveEnabled ? "ON" : "OFF", portionSteps,
                motorReverse ? 1 : 0, motorStepDelayUs, sensorDistFull, sensorDistEmpty);
}

void clearConfig() {
  preferences.clear();
  savedSSID = "";
  savedPassword = "";
  userEmail = "";
  deviceSecret = "";
  scheduleCount = 0;
  portionSteps = DEFAULT_PORTION_STEPS;
  motorReverse = false;
  motorStepDelayUs = DEFAULT_MOTOR_DELAY_US;
  sensorDistFull = DEFAULT_SENSOR_DIST_FULL;
  sensorDistEmpty = DEFAULT_SENSOR_DIST_EMPTY;
  deviceRegistered = false;
  pendingFeedCount = 0;
  Serial.println("[CONFIG] Limpo!");
}

// ==================== TEMPO PERSISTENTE (FLASH) ====================

void saveTimeToFlash() {
  time_t now;
  time(&now);
  if (now > 1700000000) {  // Sanity check: depois de 2023
    preferences.putULong64("lastTime", (uint64_t)now);
    preferences.putBool("timeSynced", true);
    Serial.printf("[TIME] Salvo na flash: %ld\n", now);
  }
}

void loadTimeFromFlash() {
  if (preferences.getBool("timeSynced", false)) {
    time_t savedTime = (time_t)preferences.getULong64("lastTime", 0);
    if (savedTime > 1700000000) {  // Sanity check
      // Configura o RTC interno com a hora salva
      struct timeval tv;
      tv.tv_sec = savedTime;
      tv.tv_usec = 0;
      settimeofday(&tv, NULL);

      lastSyncedTime = savedTime;
      timeWasSynced = true;

      Serial.printf("[TIME] Carregado da flash: %ld\n", savedTime);

      struct tm timeinfo;
      if (getLocalTime(&timeinfo)) {
        Serial.printf("[TIME] Hora restaurada: %02d:%02d:%02d\n",
                      timeinfo.tm_hour, timeinfo.tm_min, timeinfo.tm_sec);
      }
    }
  }
}

// ==================== FILA DE ALIMENTACOES OFFLINE ====================

void savePendingFeedsToFlash() {
  preferences.putInt("pendingCount", pendingFeedCount);
  for (int i = 0; i < pendingFeedCount && i < MAX_PENDING_FEEDS; i++) {
    String key = "pf" + String(i);
    preferences.putULong64((key + "t").c_str(), (uint64_t)pendingFeeds[i].timestamp);
    preferences.putUChar((key + "d").c_str(), pendingFeeds[i].doseSize);
    preferences.putString((key + "p").c_str(), pendingFeeds[i].petName);
    preferences.putString((key + "r").c_str(), pendingFeeds[i].trigger);  // r = trigger type
  }
  Serial.printf("[OFFLINE] %d alimentacoes pendentes salvas na flash\n", pendingFeedCount);
}

void loadPendingFeedsFromFlash() {
  pendingFeedCount = preferences.getInt("pendingCount", 0);
  if (pendingFeedCount > MAX_PENDING_FEEDS) pendingFeedCount = MAX_PENDING_FEEDS;

  for (int i = 0; i < pendingFeedCount; i++) {
    String key = "pf" + String(i);
    pendingFeeds[i].timestamp = (time_t)preferences.getULong64((key + "t").c_str(), 0);
    pendingFeeds[i].doseSize = preferences.getUChar((key + "d").c_str(), 2);
    String pet = preferences.getString((key + "p").c_str(), "Pet");
    strncpy(pendingFeeds[i].petName, pet.c_str(), 31);
    pendingFeeds[i].petName[31] = '\0';
    String trig = preferences.getString((key + "r").c_str(), "scheduled");  // r = trigger type
    strncpy(pendingFeeds[i].trigger, trig.c_str(), 15);
    pendingFeeds[i].trigger[15] = '\0';
    pendingFeeds[i].valid = true;
  }

  if (pendingFeedCount > 0) {
    Serial.printf("[OFFLINE] %d alimentacoes pendentes carregadas da flash\n", pendingFeedCount);
  }
}

void addPendingFeed(int doseSize, const char* petName, const char* trigger) {
  if (pendingFeedCount >= MAX_PENDING_FEEDS) {
    Serial.println("[OFFLINE] Fila cheia! Removendo mais antiga...");
    // Shift array para remover a mais antiga
    for (int i = 0; i < MAX_PENDING_FEEDS - 1; i++) {
      pendingFeeds[i] = pendingFeeds[i + 1];
    }
    pendingFeedCount = MAX_PENDING_FEEDS - 1;
  }

  // Pega timestamp atual (estimado ou real)
  time_t now;
  struct tm timeinfo;
  if (getLocalTime(&timeinfo)) {
    time(&now);
  } else if (estimateOfflineTime(&timeinfo)) {
    now = mktime(&timeinfo);
  } else {
    now = lastSyncedTime + lastSleepDuration;  // Melhor estimativa
  }

  pendingFeeds[pendingFeedCount].timestamp = now;
  pendingFeeds[pendingFeedCount].doseSize = doseSize;
  if (petName != nullptr) {
    strncpy(pendingFeeds[pendingFeedCount].petName, petName, 31);
  } else {
    strcpy(pendingFeeds[pendingFeedCount].petName, "Pet");
  }
  pendingFeeds[pendingFeedCount].petName[31] = '\0';
  // Salva o tipo de trigger
  strncpy(pendingFeeds[pendingFeedCount].trigger, trigger, 15);
  pendingFeeds[pendingFeedCount].trigger[15] = '\0';
  pendingFeeds[pendingFeedCount].valid = true;
  pendingFeedCount++;

  // Salva imediatamente na flash
  savePendingFeedsToFlash();

  Serial.printf("[OFFLINE] Alimentacao adicionada a fila (%d pendentes, trigger=%s)\n", pendingFeedCount, trigger);
}

void sendPendingFeeds() {
  if (!wifiConnected || pendingFeedCount == 0) return;

  Serial.printf("[OFFLINE] Enviando %d alimentacoes pendentes...\n", pendingFeedCount);

  int sent = 0;
  for (int i = 0; i < pendingFeedCount; i++) {
    if (!pendingFeeds[i].valid) continue;

    HTTPClient http;
    String url = serverUrl + "/api/feed/log";
    http.begin(httpsClient, url);
    http.addHeader("Content-Type", "application/json");
    if (deviceSecret.length()) http.addHeader("X-Device-Secret", deviceSecret);
    http.setTimeout(10000);

    String size = pendingFeeds[i].doseSize == 1 ? "small" :
                  pendingFeeds[i].doseSize == 3 ? "large" : "medium";

    // Formata timestamp para ISO string
    struct tm* tmInfo = localtime(&pendingFeeds[i].timestamp);
    char timeStr[30];
    strftime(timeStr, sizeof(timeStr), "%Y-%m-%dT%H:%M:%S", tmInfo);

    StaticJsonDocument<512> doc;
    doc["device_id"] = deviceId;
    doc["size"] = size;
    doc["trigger"] = pendingFeeds[i].trigger;  // Usa o trigger armazenado
    doc["offline"] = true;  // Marca como alimentacao offline
    doc["executed_at"] = timeStr;  // Quando foi executada
    if (strlen(pendingFeeds[i].petName) > 0) {
      doc["pet_name"] = pendingFeeds[i].petName;
    }

    String json;
    serializeJson(doc, json);

    Serial.printf("[OFFLINE] Enviando: %s\n", json.c_str());

    int httpCode = http.POST(json);
    if (httpCode == 200 || httpCode == 201) {
      Serial.printf("[OFFLINE] Alimentacao %d enviada!\n", i + 1);
      pendingFeeds[i].valid = false;
      sent++;
    } else {
      Serial.printf("[OFFLINE] ERRO ao enviar %d: HTTP %d\n", i + 1, httpCode);
    }

    http.end();
    delay(500);  // Pequeno delay entre requisicoes
  }

  // Remove os enviados
  if (sent > 0) {
    int newCount = 0;
    for (int i = 0; i < pendingFeedCount; i++) {
      if (pendingFeeds[i].valid) {
        if (newCount != i) {
          pendingFeeds[newCount] = pendingFeeds[i];
        }
        newCount++;
      }
    }
    pendingFeedCount = newCount;
    savePendingFeedsToFlash();
    Serial.printf("[OFFLINE] %d enviadas, %d restantes\n", sent, pendingFeedCount);
  }
}

// ==================== COMUNICACAO COM SERVIDOR ====================

void registerDevice() {
  if (userEmail.length() == 0) return;
  // Já temos o segredo salvo => dispositivo já reivindicado, não precisa registrar de novo
  if (deviceSecret.length() > 0) { deviceRegistered = true; return; }

  Serial.println("[REGISTRO] Registrando dispositivo...");

  HTTPClient http;
  String url = serverUrl + "/api/devices/auto-register";
  http.begin(httpsClient, url);
  http.addHeader("Content-Type", "application/json");
  http.setTimeout(10000);

  StaticJsonDocument<256> doc;
  doc["deviceId"] = deviceId;
  doc["email"] = userEmail;
  doc["name"] = "PetFeeder " + deviceId.substring(3);

  String json;
  serializeJson(doc, json);

  int httpCode = http.POST(json);

  if (httpCode == 200 || httpCode == 201) {
    String response = http.getString();
    StaticJsonDocument<384> resp;
    if (!deserializeJson(resp, response) && resp.containsKey("device_secret")) {
      deviceSecret = resp["device_secret"].as<String>();
      preferences.putString("dsecret", deviceSecret);
      Serial.println("[OK] Dispositivo registrado e segredo salvo!");
    } else {
      Serial.println("[OK] Dispositivo registrado.");
    }
    deviceRegistered = true;
  } else {
    String response = http.getString();
    Serial.printf("[ERRO] Registro falhou: %d - %s\n", httpCode, response.c_str());
  }

  http.end();
}

// Retorna o modo atual do ESP32
String getCurrentMode() {
  if (configMode) return "config";
  if (waitingForSchedules) return "waiting";
  if (activeMode) return "active";
  return "sleep";  // Vai dormir
}

void sendStatus() {
  if (!wifiConnected || deviceId.length() == 0) return;

  float foodLevel = readFoodLevel();
  if (foodLevel < 0) foodLevel = 0;

  HTTPClient http;
  String url = serverUrl + "/api/devices/" + deviceId + "/status";
  http.begin(httpsClient, url);
  http.addHeader("Content-Type", "application/json");
  if (deviceSecret.length()) http.addHeader("X-Device-Secret", deviceSecret);
  http.setTimeout(10000);

  StaticJsonDocument<512> doc;
  doc["food_level"] = (int)foodLevel;
  doc["rssi"] = WiFi.RSSI();
  doc["ip"] = WiFi.localIP().toString();
  doc["schedules_count"] = scheduleCount;
  doc["waiting_config"] = waitingForSchedules;
  doc["boot_count"] = bootCount;
  doc["mode"] = getCurrentMode();
  doc["power_save_enabled"] = powerSaveEnabled;
  doc["portion_steps"] = portionSteps;
  doc["motor_reverse"] = motorReverse;
  doc["motor_step_delay_us"] = motorStepDelayUs;
  doc["sensor_dist_full"] = sensorDistFull;
  doc["sensor_dist_empty"] = sensorDistEmpty;
  if (lastValidDistanceCm > 0) {
    doc["distance_cm"] = ((int)(lastValidDistanceCm * 10.0f + 0.5f)) / 10.0f;
  }

  String json;
  serializeJson(doc, json);

  int httpCode = http.POST(json);

  if (httpCode == 200) {
    Serial.printf("[STATUS] Enviado: %d%%\n", (int)foodLevel);
  } else {
    Serial.printf("[ERRO] Status: %d\n", httpCode);
  }

  http.end();

  if (foodLevel < 20) {
    Serial.println("[ALERTA] Nivel de comida baixo!");
  }
}

void sendFeedingLog(int doseSize, const char* petName, const char* trigger) {
  // Se offline, adiciona a fila para enviar depois
  if (!wifiConnected || deviceId.length() == 0) {
    Serial.println("[LOG] Offline - adicionando a fila de pendentes");
    addPendingFeed(doseSize, petName, trigger);  // Passa o trigger para a fila
    return;
  }

  HTTPClient http;
  String url = serverUrl + "/api/feed/log";
  http.begin(httpsClient, url);
  http.addHeader("Content-Type", "application/json");
  if (deviceSecret.length()) http.addHeader("X-Device-Secret", deviceSecret);

  String size = doseSize == 1 ? "small" : doseSize == 3 ? "large" : "medium";

  StaticJsonDocument<256> doc;
  doc["device_id"] = deviceId;
  doc["size"] = size;
  doc["trigger"] = trigger;  // Usa o trigger passado como parametro
  doc["food_level_after"] = (int)readFoodLevel();
  if (petName != nullptr) {
    doc["pet_name"] = petName;  // Envia nome do pet para o servidor
  }

  String json;
  serializeJson(doc, json);

  Serial.printf("[LOG] Enviando: %s\n", json.c_str());

  int httpCode = http.POST(json);
  if (httpCode == 200) {
    Serial.println("[LOG] Alimentacao registrada no servidor");
  } else {
    Serial.printf("[LOG] ERRO ao registrar: HTTP %d - adicionando a fila\n", httpCode);
    // Se falhou, adiciona a fila para tentar novamente depois
    // (repassando o trigger: sem isso um feed de botao virava "scheduled")
    addPendingFeed(doseSize, petName, trigger);
  }
  http.end();
}

bool fetchSchedules() {
  if (!wifiConnected || deviceId.length() == 0) return false;

  Serial.println("[SYNC] Buscando horarios...");

  HTTPClient http;
  String url = serverUrl + "/api/devices/" + deviceId + "/schedules";
  http.begin(httpsClient, url);
  if (deviceSecret.length()) http.addHeader("X-Device-Secret", deviceSecret);
  http.setTimeout(10000);

  int httpCode = http.GET();

  if (httpCode == 200) {
    String payload = http.getString();
    Serial.printf("[SYNC] Resposta: %s\n", payload.c_str());

    StaticJsonDocument<4096> doc;  // Aumentado para suportar ate 40 horarios
    DeserializationError error = deserializeJson(doc, payload);

    if (error) {
      Serial.printf("[ERRO] JSON parse: %s\n", error.c_str());
    }

    if (!error && doc["success"]) {
      JsonArray data = doc["data"];
      scheduleCount = 0;

      // Ler configuracao de power_save do servidor
      if (doc.containsKey("power_save")) {
        powerSaveEnabled = doc["power_save"].as<bool>();
        Serial.printf("[CONFIG] power_save recebido do servidor: %s\n", powerSaveEnabled ? "true" : "false");
        Serial.printf("[CONFIG] Modo Economia: %s\n", powerSaveEnabled ? "ATIVADO (Deep Sleep)" : "DESATIVADO (Polling ativo)");
      } else {
        Serial.println("[AVISO] Servidor nao enviou power_save, mantendo default: ATIVADO");
      }

      // Ler configuracao de tamanho da porcao (passos de 1 porcao)
      if (doc.containsKey("portion_steps")) {
        int receivedSteps = doc["portion_steps"].as<int>();
        if (receivedSteps >= MIN_PORTION_STEPS && receivedSteps <= MAX_PORTION_STEPS) {
          portionSteps = receivedSteps;
          Serial.printf("[CONFIG] portion_steps recebido do servidor: %d (%.2f voltas)\n",
                        portionSteps, (float)portionSteps / STEPS_PER_REV);
        } else {
          Serial.printf("[AVISO] portion_steps fora da faixa (%d), mantendo %d\n",
                        receivedSteps, portionSteps);
        }
      }

      if (doc.containsKey("motor_reverse")) {
        motorReverse = doc["motor_reverse"].as<bool>();
        Serial.printf("[CONFIG] motor_reverse recebido: %s\n", motorReverse ? "REVERSO" : "NORMAL");
      }

      if (doc.containsKey("motor_step_delay_us")) {
        int receivedDelay = doc["motor_step_delay_us"].as<int>();
        if (receivedDelay >= MIN_MOTOR_DELAY_US && receivedDelay <= MAX_MOTOR_DELAY_US) {
          motorStepDelayUs = receivedDelay;
          Serial.printf("[CONFIG] motor_step_delay_us recebido: %dus\n", motorStepDelayUs);
        }
      }

      if (doc.containsKey("sensor_dist_full") && doc.containsKey("sensor_dist_empty")) {
        int rFull = doc["sensor_dist_full"].as<int>();
        int rEmpty = doc["sensor_dist_empty"].as<int>();
        if (rFull >= MIN_SENSOR_DIST_CM && rEmpty <= MAX_SENSOR_DIST_CM && rEmpty >= rFull + 3) {
          sensorDistFull = rFull;
          sensorDistEmpty = rEmpty;
          Serial.printf("[CONFIG] Sensor HC-SR04 recebido: cheio=%dcm, vazio=%dcm\n",
                        sensorDistFull, sensorDistEmpty);
        }
      }

      for (JsonObject item : data) {
        if (scheduleCount >= 40) break;

        // ID do horário no servidor: chave da trava anti-reexecução.
        // Fallback para hora*60+min caso um servidor antigo não envie o id.
        schedules[scheduleCount].id = item["id"].isNull()
          ? (uint16_t)(((int)item["hour"]) * 60 + ((int)item["minute"]))
          : (uint16_t)(item["id"].as<unsigned int>());

        schedules[scheduleCount].hour = item["hour"];
        schedules[scheduleCount].minute = item["minute"];

        String size = item["size"] | "medium";
        if (size == "small") schedules[scheduleCount].doseSize = 1;
        else if (size == "large") schedules[scheduleCount].doseSize = 3;
        else schedules[scheduleCount].doseSize = 2;

        schedules[scheduleCount].active = item["active"] | true;

        // Parse dias
        schedules[scheduleCount].days = 0x7F;  // Default: todos os dias
        if (item.containsKey("days")) {
          JsonArray daysArr = item["days"];
          schedules[scheduleCount].days = 0;
          for (int d : daysArr) {
            schedules[scheduleCount].days |= (1 << d);
          }
        }

        // Nome do pet
        const char* pet = item["pet"] | "Pet";
        strncpy(schedules[scheduleCount].petName, pet, 31);
        schedules[scheduleCount].petName[31] = '\0';

        Serial.printf("  [%d] id=%u %02d:%02d %s dose=%d dias=0x%02X\n",
          scheduleCount + 1,
          schedules[scheduleCount].id,
          schedules[scheduleCount].hour,
          schedules[scheduleCount].minute,
          schedules[scheduleCount].petName,
          schedules[scheduleCount].doseSize,
          schedules[scheduleCount].days);

        scheduleCount++;
      }

      Serial.printf("[OK] %d horarios sincronizados\n", scheduleCount);
      saveSchedulesToFlash();
      http.end();
      return true;
    }
  } else {
    Serial.printf("[ERRO] Sync: %d\n", httpCode);
  }

  http.end();
  return false;
}

void checkCommands() {
  if (!wifiConnected || deviceId.length() == 0) {
    Serial.println("[COMMANDS] Sem WiFi ou deviceId");
    return;
  }

  HTTPClient http;
  String url = serverUrl + "/api/devices/" + deviceId + "/commands";
  Serial.printf("[COMMANDS] GET %s\n", url.c_str());
  http.begin(httpsClient, url);
  if (deviceSecret.length()) http.addHeader("X-Device-Secret", deviceSecret);
  http.setTimeout(5000);

  int httpCode = http.GET();
  Serial.printf("[COMMANDS] HTTP %d\n", httpCode);

  if (httpCode == 200) {
    String payload = http.getString();
    Serial.printf("[COMMANDS] Resposta: %s\n", payload.c_str());
    StaticJsonDocument<384> doc;

    if (!deserializeJson(doc, payload) && doc.containsKey("command")) {
      String cmd = doc["command"].as<String>();

      if (cmd == "feed") {
        String size = doc["size"] | "medium";
        int doseSize = size == "small" ? 1 : size == "large" ? 3 : 2;
        bool rev = doc.containsKey("reverse") ? doc["reverse"].as<bool>() : motorReverse;
        int delayUs = doc.containsKey("step_delay_us")
          ? clampMotorDelayUs(doc["step_delay_us"].as<int>())
          : motorStepDelayUs;
        if (doc.containsKey("steps")) {
          int customSteps = doc["steps"].as<int>();
          if (customSteps >= MIN_PORTION_STEPS && customSteps <= MAX_SINGLE_DISPENSE_STEPS) {
            Serial.printf("[COMANDO] Alimentar remoto: %s (%d passos, rev=%d, delay=%dus)\n",
                          size.c_str(), customSteps, rev ? 1 : 0, delayUs);
            rotateMotorSteps(customSteps, rev, delayUs);
          } else {
            Serial.printf("[COMANDO] Alimentar remoto: %s (steps fora da faixa, usando porcao salva)\n", size.c_str());
            dispense(doseSize);
          }
        } else {
          Serial.printf("[COMANDO] Alimentar remoto: %s\n", size.c_str());
          dispense(doseSize);
        }
        // NAO chama sendFeedingLog() - o backend ja registrou no /api/feed/now
        // Isso evita duplicar entradas no historico
        sendStatus();
      } else if (cmd == "test_motor") {
        int testSteps = clampPortionSteps(doc["steps"] | portionSteps);
        bool rev = doc.containsKey("reverse") ? doc["reverse"].as<bool>() : motorReverse;
        int delayUs = doc.containsKey("step_delay_us")
          ? clampMotorDelayUs(doc["step_delay_us"].as<int>())
          : motorStepDelayUs;
        Serial.printf("[COMANDO] Teste de 1 porcao: %d passos (%.2f voltas, rev=%d, delay=%dus)\n",
                      testSteps, (float)testSteps / STEPS_PER_REV, rev ? 1 : 0, delayUs);
        rotateMotorSteps(testSteps, rev, delayUs);
        // Teste de calibracao NAO entra no historico de alimentacao
        sendStatus();
      } else if (cmd == "unjam") {
        int unjamSteps = doc["steps"] | DEFAULT_UNJAM_STEPS;
        int delayUs = doc.containsKey("step_delay_us")
          ? clampMotorDelayUs(doc["step_delay_us"].as<int>())
          : motorStepDelayUs;
        Serial.printf("[COMANDO] Destravar motor (%d passos, delay=%dus)\n", unjamSteps, delayUs);
        unjamMotor(unjamSteps, delayUs);
        sendStatus();
      } else if (cmd == "sync") {
        Serial.println("[COMANDO] Sync");
        fetchSchedules();
        // Verifica horários imediatamente após sync (caso algum esteja pendente)
        checkScheduledFeeding();
      } else if (cmd == "check_level") {
        Serial.println("[COMANDO] Verificar nivel de racao");
        sendStatus();  // Le o sensor e envia pro servidor
      } else if (cmd == "restart") {
        Serial.println("[COMANDO] Reiniciar dispositivo");
        http.end();
        delay(200);
        ESP.restart();
      }
    } else {
      Serial.println("[COMMANDS] Nenhum comando pendente");
    }
  } else {
    Serial.printf("[COMMANDS] ERRO HTTP: %d\n", httpCode);
    if (httpCode == 401 || httpCode == 404) {
      // Segredo rejeitado / dispositivo desconhecido: limpa para re-registrar no proximo ciclo
      Serial.println("[COMMANDS] Segredo invalido - limpando para re-registrar");
      deviceSecret = "";
      preferences.putString("dsecret", "");
      deviceRegistered = false;
    }
  }

  http.end();
}

// ==================== DEEP SLEEP ====================

void scheduleNextWakeup() {
  struct tm timeinfo;
  if (!getLocalTime(&timeinfo)) {
    Serial.println("[SLEEP] Sem hora. Dormindo 1 hora...");
    goToSleep(3600);
    return;
  }

  int currentMins = timeinfo.tm_hour * 60 + timeinfo.tm_min;
  int currentDay = timeinfo.tm_wday;
  int minSleepMins = 24 * 60;
  bool foundSchedule = false;

  // Procura proximo horario
  for (int dayOffset = 0; dayOffset < 7; dayOffset++) {
    int checkDay = (currentDay + dayOffset) % 7;

    for (int i = 0; i < scheduleCount; i++) {
      if (!schedules[i].active) continue;
      if (!(schedules[i].days & (1 << checkDay))) continue;

      int scheduleMins = schedules[i].hour * 60 + schedules[i].minute;

      if (dayOffset == 0 && scheduleMins <= currentMins + 1) continue;

      int sleepMins;
      if (dayOffset == 0) {
        sleepMins = scheduleMins - currentMins;
      } else {
        sleepMins = (24 * 60 - currentMins) + (dayOffset - 1) * 24 * 60 + scheduleMins;
      }

      if (sleepMins < minSleepMins) {
        minSleepMins = sleepMins;
        foundSchedule = true;
      }
    }

    if (foundSchedule && dayOffset == 0) break;
  }

  if (foundSchedule) {
    int syncMins = SYNC_INTERVAL_HOURS * 60;
    if (minSleepMins > syncMins) {
      minSleepMins = syncMins;
      Serial.printf("[SLEEP] Sync em %d min\n", minSleepMins);
    } else {
      Serial.printf("[SLEEP] Alimentacao em %d min\n", minSleepMins);
    }
  } else {
    minSleepMins = SYNC_INTERVAL_HOURS * 60;
    Serial.printf("[SLEEP] Sem horarios. Sync em %d min\n", minSleepMins);
  }

  goToSleep(minSleepMins * 60);
}

void goToSleep(uint32_t seconds) {
  Serial.printf("[SLEEP] Dormindo por %d segundos...\n\n", seconds);

  // Salva duração do sono para estimar tempo offline
  lastSleepDuration = seconds;

  // Atualiza lastSyncedTime antes de dormir (se tiver tempo sincronizado)
  if (timeWasSynced) {
    time(&lastSyncedTime);  // Salva o tempo atual
    Serial.printf("[SLEEP] Tempo salvo: %ld (vai acordar em ~%ld)\n",
                  lastSyncedTime, lastSyncedTime + seconds);
  }

  WiFi.disconnect(true);
  WiFi.mode(WIFI_OFF);
  stopMotor();

  esp_sleep_enable_timer_wakeup(seconds * 1000000ULL);
  esp_deep_sleep_start();
}

// Estima tempo atual quando offline (baseado no último tempo sincronizado)
// No modo ativo usa millis(), no Deep Sleep usa lastSleepDuration
bool estimateOfflineTime(struct tm* timeinfo) {
  if (!timeWasSynced || lastSyncedTime == 0) {
    Serial.println("[OFFLINE] Nunca sincronizou - impossivel estimar tempo");
    return false;
  }

  uint32_t elapsedSeconds;

  // No modo ativo, usa millis() para calcular tempo decorrido
  if (activeMode && lastSyncMillis > 0) {
    elapsedSeconds = (millis() - lastSyncMillis) / 1000;
    Serial.printf("[OFFLINE] Modo ativo: %lu segundos desde sync\n", elapsedSeconds);
  } else {
    // No Deep Sleep, usa duração do sono
    elapsedSeconds = lastSleepDuration;
  }

  // Estima tempo atual = último tempo salvo + tempo decorrido
  time_t estimatedTime = lastSyncedTime + elapsedSeconds;

  // Converte para struct tm
  struct tm* tmpTime = localtime(&estimatedTime);
  if (tmpTime) {
    memcpy(timeinfo, tmpTime, sizeof(struct tm));
    Serial.printf("[OFFLINE] Tempo estimado: %02d:%02d (sync + %ds)\n",
                  timeinfo->tm_hour, timeinfo->tm_min, elapsedSeconds);
    return true;
  }

  return false;
}

// ==================== VERIFICACAO DE HORARIOS ====================

// Persiste a trava na flash (NVS).
// A trava vivia só em RTC RAM: sobrevivia ao deep sleep, mas NAO a uma queda
// de energia. Uma piscada de luz logo apos alimentar fazia o horario cair de
// novo na janela de recuperacao e o pet comia duas vezes.
void saveExecutedToFlash() {
  preferences.putInt("execDay", lastExecutionDay);
  preferences.putUChar("execCount", executedCount);
  preferences.putBytes("execIds", executedIds, sizeof(executedIds));
}

void loadExecutedFromFlash() {
  int savedDay = preferences.getInt("execDay", -1);
  uint8_t savedCount = preferences.getUChar("execCount", 0);
  if (savedDay < 0 || savedCount == 0) return;
  if (savedCount > MAX_EXECUTED_SCHEDULES) savedCount = MAX_EXECUTED_SCHEDULES;

  size_t len = preferences.getBytes("execIds", executedIds, sizeof(executedIds));
  if (len != sizeof(executedIds)) return;  // dado incompleto: ignora

  lastExecutionDay = savedDay;
  executedCount = savedCount;
  Serial.printf("[EXEC] Trava restaurada da flash: dia %d, %d execucoes\n", savedDay, savedCount);
}

// Verifica se um horário já foi executado hoje (pelo ID do horário)
bool wasScheduleExecutedToday(uint16_t scheduleId) {
  for (int i = 0; i < executedCount && i < MAX_EXECUTED_SCHEDULES; i++) {
    if (executedIds[i] == scheduleId) {
      return true;
    }
  }
  return false;
}

// Marca um horário como executado hoje.
// Ao encher, descarta o MAIS ANTIGO em vez de parar de marcar — se a trava
// deixasse de registrar, o mesmo horario dispararia repetidamente na janela.
void markScheduleExecuted(uint16_t scheduleId) {
  if (executedCount >= MAX_EXECUTED_SCHEDULES) {
    for (int i = 0; i < MAX_EXECUTED_SCHEDULES - 1; i++) {
      executedIds[i] = executedIds[i + 1];
    }
    executedCount = MAX_EXECUTED_SCHEDULES - 1;
    Serial.println("[EXEC] Limite atingido: descartando a marcacao mais antiga");
  }
  executedIds[executedCount] = scheduleId;
  executedCount++;
  saveExecutedToFlash();
  Serial.printf("[EXEC] Horario id=%u marcado como executado (total: %d)\n", scheduleId, executedCount);
}

// Reseta as execuções para novo dia
void resetDailyExecutions(int dayOfMonth) {
  Serial.printf("[HORARIOS] Novo dia (%d), resetando execucoes\n", dayOfMonth);
  for (int i = 0; i < MAX_EXECUTED_SCHEDULES; i++) {
    executedIds[i] = 0xFFFF;  // Marca como vazio
  }
  executedCount = 0;
  lastExecutionDay = dayOfMonth;
  saveExecutedToFlash();
}

void checkScheduledFeeding() {
  struct tm timeinfo;
  bool usingEstimatedTime = false;

  if (!getLocalTime(&timeinfo)) {
    // Tenta usar tempo estimado (modo offline)
    if (estimateOfflineTime(&timeinfo)) {
      usingEstimatedTime = true;
    } else {
      Serial.println("[HORARIOS] Sem hora - nem NTP nem estimativa. Pulando verificacao.");
      return;
    }
  }

  int currentHour = timeinfo.tm_hour;
  int currentMinute = timeinfo.tm_min;
  int currentDay = timeinfo.tm_wday;  // 0=Dom, 1=Seg, ...
  int currentDayOfMonth = timeinfo.tm_mday;
  int currentMins = currentHour * 60 + currentMinute;

  // Reseta execuções se mudou o dia
  if (lastExecutionDay != currentDayOfMonth) {
    resetDailyExecutions(currentDayOfMonth);
  }

  Serial.printf("[HORARIOS] Verificando %d horarios (atual: %02d:%02d:%02d, dia_semana=%d)%s\n",
                scheduleCount, currentHour, currentMinute, timeinfo.tm_sec, currentDay,
                usingEstimatedTime ? " [OFFLINE]" : "");
  Serial.printf("[HORARIOS] Execucoes hoje: %d\n", executedCount);

  for (int i = 0; i < scheduleCount && i < 40; i++) {
    if (!schedules[i].active) {
      Serial.printf("  [%d] %02d:%02d %s -> INATIVO\n", i, schedules[i].hour, schedules[i].minute, schedules[i].petName);
      continue;
    }

    if (!(schedules[i].days & (1 << currentDay))) {
      Serial.printf("  [%d] %02d:%02d %s -> NAO HOJE (dias=0x%02X, hoje=%d)\n",
                    i, schedules[i].hour, schedules[i].minute, schedules[i].petName, schedules[i].days, currentDay);
      continue;
    }

    // Verifica se este horário específico já foi executado hoje.
    // A chave é o ID do horário: dois pets podem ter horários no mesmo minuto
    // e cada um precisa da própria marcação.
    if (wasScheduleExecutedToday(schedules[i].id)) {
      Serial.printf("  [%d] %02d:%02d %s (id=%u) -> JA EXECUTADO HOJE\n",
                    i, schedules[i].hour, schedules[i].minute, schedules[i].petName, schedules[i].id);
      continue;
    }

    int scheduleMins = schedules[i].hour * 60 + schedules[i].minute;
    int diffMins = currentMins - scheduleMins;

    // DEBUG: Mostra cada horário sendo verificado
    Serial.printf("  [%d] %02d:%02d %s dose=%d diff=%d min ",
                  i, schedules[i].hour, schedules[i].minute,
                  schedules[i].petName, schedules[i].doseSize, diffMins);

    // Executa se:
    // 1. Está no horário EXATO ou até 1 min depois (NUNCA antes!)
    // 2. OU passou recentemente (fallback - até FALLBACK_WINDOW_MINUTES)
    bool isOnTime = (diffMins >= 0 && diffMins <= 1);  // Só no horário ou 1 min depois
    bool isMissed = (diffMins > 1 && diffMins <= FALLBACK_WINDOW_MINUTES);

    if (isOnTime || isMissed) {
      Serial.println(isOnTime ? "-> EXECUTAR!" : "-> EXECUTAR (recuperando)");
      if (isMissed) {
        Serial.printf("[FALLBACK] Horario %02d:%02d perdido (passou %d min) - recuperando...\n",
                      schedules[i].hour, schedules[i].minute, diffMins);
      }

      Serial.printf("\n*** ALIMENTANDO: %s - Horario %02d:%02d - Dose: %s ***\n\n",
                    schedules[i].petName, schedules[i].hour, schedules[i].minute,
                    schedules[i].doseSize == 1 ? "Pequena" : schedules[i].doseSize == 3 ? "Grande" : "Media");

      // Marca como executado ANTES de dispensar (evita duplicação).
      // Já persiste na flash, então uma queda de energia no meio não faz o
      // horário ser executado de novo no próximo boot.
      markScheduleExecuted(schedules[i].id);

      dispense(schedules[i].doseSize);
      sendFeedingLog(schedules[i].doseSize, schedules[i].petName);  // Envia nome do pet
      sendStatus();  // Também verifica nível após alimentar

      // Continua verificando outros horários (pode ter mais de um no mesmo período)
    } else {
      // Mostra motivo de não executar
      if (diffMins < 0) {
        Serial.printf("-> AGUARDAR (%d min restantes)\n", -diffMins);
      } else {
        Serial.printf("-> PASSOU (fora da janela de %d min)\n", FALLBACK_WINDOW_MINUTES);
      }
    }
  }
}

// ==================== WIFI ====================

bool connectWiFi() {
  Serial.printf("[WIFI] Conectando a %s", savedSSID.c_str());
  WiFi.mode(WIFI_STA);
  WiFi.begin(savedSSID.c_str(), savedPassword.c_str());

  int attempts = 0;
  while (WiFi.status() != WL_CONNECTED && attempts < 30) {
    delay(500);
    Serial.print(".");
    attempts++;
  }
  Serial.println();

  wifiConnected = (WiFi.status() == WL_CONNECTED);
  if (wifiConnected) {
    httpsClient.setInsecure();
    Serial.printf("[OK] IP: %s\n", WiFi.localIP().toString().c_str());
  }
  return wifiConnected;
}

// ==================== CAPTIVE PORTAL ====================

void handleRoot() {
  String devId = getDeviceId();
  String html = R"rawliteral(
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>PetFeeder Setup</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:Arial,sans-serif;background:linear-gradient(135deg,#667eea,#764ba2);min-height:100vh;padding:20px}
    .container{max-width:400px;margin:0 auto;background:#fff;border-radius:20px;padding:30px;box-shadow:0 20px 60px rgba(0,0,0,.3)}
    h1{text-align:center;color:#333;margin-bottom:10px}
    .subtitle{text-align:center;color:#666;margin-bottom:20px}
    .icon{text-align:center;font-size:60px;margin-bottom:20px}
    label{display:block;margin-bottom:5px;color:#333;font-weight:500}
    input{width:100%;padding:15px;margin-bottom:20px;border:2px solid #eee;border-radius:10px;font-size:16px}
    input:focus{border-color:#667eea;outline:none}
    button{width:100%;padding:15px;background:linear-gradient(135deg,#667eea,#764ba2);color:#fff;border:none;border-radius:10px;font-size:18px;font-weight:bold;cursor:pointer}
    button:hover{transform:translateY(-2px);box-shadow:0 10px 30px rgba(102,126,234,.4)}
    .scan-btn{background:#4CAF50;margin-bottom:15px}
    .networks{margin-bottom:20px}
    .network{padding:12px;background:#f5f5f5;border-radius:8px;margin-bottom:8px;cursor:pointer;display:flex;justify-content:space-between}
    .network:hover{background:#e0e0e0}
    .loading{text-align:center;padding:20px}
    .spinner{border:3px solid #f3f3f3;border-top:3px solid #667eea;border-radius:50%;width:30px;height:30px;animation:spin 1s linear infinite;margin:0 auto 10px}
    @keyframes spin{0%{transform:rotate(0deg)}100%{transform:rotate(360deg)}}
    .success{background:#4CAF50;color:#fff;padding:20px;border-radius:10px;text-align:center}
    .device-id-box{background:linear-gradient(135deg,#667eea,#764ba2);color:#fff;padding:20px;border-radius:15px;text-align:center;margin-bottom:25px}
    .device-id-box h3{margin-bottom:5px;font-size:14px;opacity:0.9}
    .device-id-box .id{font-size:28px;font-weight:bold;font-family:monospace;letter-spacing:2px}
    .device-id-box p{font-size:12px;margin-top:10px;opacity:0.8}
    .info{background:#e3f2fd;padding:15px;border-radius:10px;margin-top:20px;font-size:13px;color:#1565c0}
  </style>
</head>
<body>
  <div class="container">
    <div class="icon">&#128054;</div>
    <h1>PetFeeder Setup</h1>
    <p class="subtitle">Configure seu alimentador</p>

    <div class="device-id-box">
      <h3>ID DO DISPOSITIVO</h3>
      <div class="id">)rawliteral" + devId + R"rawliteral(</div>
      <p>Sera vinculado automaticamente a sua conta</p>
    </div>

    <div id="form">
      <form id="configForm" onsubmit="saveConfig(event)">
        <label>Email da sua conta PetFeeder *</label>
        <input type="email" id="email" placeholder="seu@email.com" required>
        <hr style="border:none;border-top:1px solid #eee;margin:20px 0">
        <button type="button" class="scan-btn" onclick="scanNetworks()">Buscar Redes WiFi</button>
        <div id="networks" class="networks"></div>
        <label>Rede WiFi *</label>
        <input type="text" id="ssid" placeholder="Selecione acima ou digite" required>
        <label>Senha WiFi *</label>
        <input type="password" id="password" placeholder="Senha da rede" required>
        <button type="submit">Conectar e Vincular</button>
      </form>
    </div>
    <div id="loading" class="loading" style="display:none">
      <div class="spinner"></div>
      <p>Conectando...</p>
    </div>
    <div id="success" class="success" style="display:none">
      <h2>Configurado!</h2>
      <p>O ESP32 vai reiniciar e vincular automaticamente na sua conta.</p>
    </div>
    <div class="info">
      <strong>Proximo passo:</strong> Acesse o site, faca login e configure os horarios de alimentacao.
      O modo economia de energia sera ativado automaticamente!
    </div>
  </div>
  <script>
    function scanNetworks(){
      document.getElementById('networks').innerHTML='<div class="loading"><div class="spinner"></div><p>Buscando...</p></div>';
      fetch('/scan').then(r=>r.json()).then(data=>{
        let html='';
        data.networks.forEach(n=>{html+='<div class="network" onclick="selectNetwork(\''+n.ssid+'\')"><span>'+n.ssid+'</span><span>'+n.rssi+' dBm</span></div>';});
        document.getElementById('networks').innerHTML=html||'<p>Nenhuma rede encontrada</p>';
      }).catch(e=>{document.getElementById('networks').innerHTML='<p>Erro ao buscar</p>';});
    }
    function selectNetwork(ssid){document.getElementById('ssid').value=ssid;document.getElementById('password').focus();}
    function saveConfig(e){
      e.preventDefault();
      document.getElementById('form').style.display='none';
      document.getElementById('loading').style.display='block';
      const data=new URLSearchParams();
      data.append('ssid',document.getElementById('ssid').value);
      data.append('password',document.getElementById('password').value);
      data.append('email',document.getElementById('email').value);
      fetch('/save',{method:'POST',body:data}).then(r=>r.json()).then(data=>{
        document.getElementById('loading').style.display='none';
        document.getElementById('success').style.display='block';
      }).catch(e=>{
        document.getElementById('loading').style.display='none';
        document.getElementById('form').style.display='block';
        alert('Erro ao salvar.');
      });
    }
  </script>
</body>
</html>
)rawliteral";
  webServer.send(200, "text/html", html);
}

void handleScan() {
  Serial.println("[SCAN] Buscando redes...");
  int n = WiFi.scanNetworks();
  String json = "{\"networks\":[";
  for (int i = 0; i < n && i < 40; i++) {
    if (i > 0) json += ",";
    json += "{\"ssid\":\"" + WiFi.SSID(i) + "\",\"rssi\":" + String(WiFi.RSSI(i)) + "}";
  }
  json += "]}";
  webServer.send(200, "application/json", json);
}

void handleSave() {
  String ssid = webServer.arg("ssid");
  String password = webServer.arg("password");
  String email = webServer.arg("email");

  Serial.println("\n[SAVE] Configurando...");
  Serial.printf("  SSID: %s\n", ssid.c_str());
  Serial.printf("  Email: %s\n", email.c_str());

  saveConfig(ssid, password, email);
  webServer.send(200, "application/json", "{\"success\":true}");

  delay(2000);
  ESP.restart();
}

void handleFeed() {
  String size = webServer.arg("size");
  int doseSize = size == "small" ? 1 : size == "large" ? 3 : 2;

  dispense(doseSize);
  // Sempre tenta registrar - se offline, vai pra fila de pendentes
  sendFeedingLog(doseSize, nullptr, "button");
  if (wifiConnected) {
    sendStatus();
  }

  webServer.send(200, "application/json", "{\"success\":true}");
}

void handleLocalStatus() {
  StaticJsonDocument<384> doc;
  doc["device_id"] = deviceId;
  doc["food_level"] = (int)readFoodLevel();
  doc["schedules"] = scheduleCount;
  doc["waiting_config"] = waitingForSchedules;
  doc["portion_steps"] = portionSteps;
  doc["motor_reverse"] = motorReverse;
  doc["motor_step_delay_us"] = motorStepDelayUs;
  doc["sensor_dist_full"] = sensorDistFull;
  doc["sensor_dist_empty"] = sensorDistEmpty;
  if (lastValidDistanceCm > 0) {
    doc["distance_cm"] = ((int)(lastValidDistanceCm * 10.0f + 0.5f)) / 10.0f;
  }

  String json;
  serializeJson(doc, json);
  webServer.send(200, "application/json", json);
}

void startConfigMode() {
  configMode = true;
  WiFi.mode(WIFI_AP);
  WiFi.softAP(AP_SSID, AP_PASS);

  Serial.println("\n========================================");
  Serial.println("    MODO CONFIGURACAO");
  Serial.println("========================================");
  Serial.printf("WiFi: %s\n", AP_SSID);
  Serial.printf("Senha: %s\n", AP_PASS);
  Serial.printf("URL: http://%s\n", WiFi.softAPIP().toString().c_str());
  Serial.println("========================================\n");

  dnsServer.start(53, "*", WiFi.softAPIP());

  webServer.on("/", handleRoot);
  webServer.on("/scan", handleScan);
  webServer.on("/save", HTTP_POST, handleSave);
  webServer.on("/feed", handleFeed);
  webServer.on("/status", handleLocalStatus);
  webServer.onNotFound(handleRoot);

  webServer.begin();
}

// Modo ativo: com horarios mas SEM Deep Sleep (power_save = false)
unsigned long lastScheduleCheck = 0;
#define SCHEDULE_CHECK_INTERVAL_MS 60000  // Verificar horarios a cada 1 min (dentro da janela de tolerancia)

void startActiveMode() {
  activeMode = true;
  waitingForSchedules = false;
  lastPollTime = millis();  // Resetar para começar polling imediatamente
  lastScheduleCheck = 0;    // Força verificacao imediata de horarios
  Serial.println("\n========================================");
  Serial.println("    MODO ATIVO (SEM DEEP SLEEP)");
  Serial.println("========================================");
  Serial.println("Modo economia DESATIVADO pelo site");
  Serial.printf("IP local: http://%s\n", WiFi.localIP().toString().c_str());
  Serial.println("Verificando comandos a cada 5s");
  Serial.println("Verificando horarios a cada 1min");
  Serial.printf("Fallback: %d min (executa horarios perdidos)\n", FALLBACK_WINDOW_MINUTES);
  Serial.println("----------------------------------------");

  // DEBUG: Mostra hora atual e horarios carregados
  struct tm timeinfo;
  if (getLocalTime(&timeinfo)) {
    Serial.printf("HORA ATUAL: %02d:%02d (dia semana=%d)\n",
                  timeinfo.tm_hour, timeinfo.tm_min, timeinfo.tm_wday);
  } else {
    Serial.println("HORA: NTP NAO SINCRONIZADO!");
  }

  Serial.printf("HORARIOS CARREGADOS: %d\n", scheduleCount);
  for (int i = 0; i < scheduleCount && i < 40; i++) {
    Serial.printf("  [%d] %02d:%02d %s dose=%d dias=0x%02X ativo=%d\n",
      i + 1,
      schedules[i].hour,
      schedules[i].minute,
      schedules[i].petName,
      schedules[i].doseSize,
      schedules[i].days,
      schedules[i].active);
  }
  Serial.printf("Execucoes hoje: %d horarios\n", executedCount);
  Serial.println("========================================\n");

  // Se nao tem horarios carregados, tenta buscar novamente
  if (scheduleCount == 0) {
    Serial.println("[AVISO] Nenhum horario carregado! Tentando sincronizar...");
    fetchSchedules();
    Serial.printf("Apos sync: %d horarios\n", scheduleCount);
  }

  // Verifica horarios imediatamente ao iniciar modo ativo
  checkScheduledFeeding();

  // Envia status com modo correto (activeMode = true agora)
  sendStatus();

  // Servidor local
  webServer.on("/", []() {
    float level = readFoodLevel();
    String html = R"rawliteral(
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>PetFeeder</title>
  <style>
    *{box-sizing:border-box;font-family:Arial}
    body{margin:0;padding:20px;background:#f5f5f5;min-height:100vh}
    .card{background:#fff;border-radius:15px;padding:25px;max-width:400px;margin:0 auto;box-shadow:0 2px 10px rgba(0,0,0,.1)}
    h1{text-align:center;color:#333}
    .status{background:#d4edda;padding:15px;border-radius:10px;margin:20px 0;text-align:center;color:#155724}
    .btn{display:block;width:100%;padding:15px;margin:10px 0;border:none;border-radius:10px;font-size:16px;cursor:pointer;color:#fff}
    .btn-med{background:#4CAF50}
    .btn-sm{background:#8BC34A}
    .btn-lg{background:#FF9800}
    .info{font-size:13px;color:#666;text-align:center;margin-top:20px}
  </style>
</head>
<body>
  <div class="card">
    <h1>PetFeeder )rawliteral" + deviceId + R"rawliteral(</h1>
    <div class="status">
      <strong>Modo Ativo</strong><br>
      )rawliteral" + String(scheduleCount) + R"rawliteral( horarios configurados
    </div>
    <button class="btn btn-med" onclick="feed('medium')">Alimentar (Media)</button>
    <button class="btn btn-sm" onclick="feed('small')">Porcao Pequena</button>
    <button class="btn btn-lg" onclick="feed('large')">Porcao Grande</button>
    <p class="info">Nivel: )rawliteral" + String((int)level) + R"rawliteral(%</p>
  </div>
  <script>
  function feed(s){fetch('/feed?size='+s).then(function(r){return r.json();}).then(function(d){alert('Alimentando!');}).catch(function(e){alert('Erro');});}
  </script>
</body>
</html>
)rawliteral";
    webServer.send(200, "text/html", html);
  });

  webServer.on("/feed", handleFeed);
  webServer.on("/status", handleLocalStatus);
  webServer.begin();
}

void startWaitingMode() {
  waitingForSchedules = true;
  activeMode = false;
  Serial.println("\n========================================");
  Serial.println("    AGUARDANDO CONFIGURACAO");
  Serial.println("========================================");
  Serial.println("Configure os horarios pelo site!");
  Serial.printf("IP local: http://%s\n", WiFi.localIP().toString().c_str());
  Serial.println("========================================\n");

  // Servidor local para alimentar manualmente
  webServer.on("/", []() {
    float level = readFoodLevel();
    String html = R"rawliteral(
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>PetFeeder</title>
  <style>
    *{box-sizing:border-box;font-family:Arial}
    body{margin:0;padding:20px;background:#f5f5f5;min-height:100vh}
    .card{background:#fff;border-radius:15px;padding:25px;max-width:400px;margin:0 auto;box-shadow:0 2px 10px rgba(0,0,0,.1)}
    h1{text-align:center;color:#333}
    .status{background:#fff3cd;padding:15px;border-radius:10px;margin:20px 0;text-align:center}
    .btn{display:block;width:100%;padding:15px;margin:10px 0;border:none;border-radius:10px;font-size:16px;cursor:pointer;color:#fff}
    .btn-med{background:#4CAF50}
    .btn-sm{background:#8BC34A}
    .btn-lg{background:#FF9800}
    .info{font-size:13px;color:#666;text-align:center;margin-top:20px}
  </style>
</head>
<body>
  <div class="card">
    <h1>PetFeeder )rawliteral" + deviceId + R"rawliteral(</h1>
    <div class="status">
      <strong>Aguardando configuracao</strong><br>
      Configure os horarios pelo site
    </div>
    <button class="btn btn-med" onclick="feed('medium')">Alimentar (Media)</button>
    <button class="btn btn-sm" onclick="feed('small')">Porcao Pequena</button>
    <button class="btn btn-lg" onclick="feed('large')">Porcao Grande</button>
    <p class="info">Nivel: )rawliteral" + String((int)level) + R"rawliteral(%</p>
  </div>
  <script>
  function feed(s){fetch('/feed?size='+s).then(function(r){return r.json();}).then(function(d){alert('Alimentando!');}).catch(function(e){alert('Erro');});}
  </script>
</body>
</html>
)rawliteral";
    webServer.send(200, "text/html", html);
  });

  webServer.on("/feed", handleFeed);
  webServer.on("/status", handleLocalStatus);
  webServer.begin();
}

// ==================== BOTAO RESET ====================

void checkResetButton() {
  if (digitalRead(RESET_PIN) == LOW) {
    Serial.println("[BOTAO] Detectado...");
    unsigned long start = millis();

    while (digitalRead(RESET_PIN) == LOW) {
      if (millis() - start > 3000) {
        Serial.println("[RESET] Limpando configuracoes...");
        clearConfig();

        for (int i = 0; i < 40; i++) {
          digitalWrite(LED_PIN, !digitalRead(LED_PIN));
          delay(100);
        }

        ESP.restart();
      }
      delay(100);
    }
  }
}

// ==================== SETUP ====================

void setupPins() {
  pinMode(MOTOR_IN1, OUTPUT);
  pinMode(MOTOR_IN2, OUTPUT);
  pinMode(MOTOR_IN3, OUTPUT);
  pinMode(MOTOR_IN4, OUTPUT);
  stopMotor();

  pinMode(TRIG_PIN, OUTPUT);
  pinMode(ECHO_PIN, INPUT);

  pinMode(LED_PIN, OUTPUT);
  pinMode(RESET_PIN, INPUT_PULLUP);

  digitalWrite(LED_PIN, HIGH);
  delay(300);
  digitalWrite(LED_PIN, LOW);
}

void testMotor() {
  Serial.println("\n[TESTE MOTOR]");
  Serial.println("  Girando motor por 0.5 segundo...");
  digitalWrite(LED_PIN, HIGH);

  // Gira apenas 500 passos (teste rapido)
  for (int i = 0; i < 500; i++) {
    setStep(stepSequence[currentStep][0],
            stepSequence[currentStep][1],
            stepSequence[currentStep][2],
            stepSequence[currentStep][3]);
    currentStep = (currentStep + 1) % 8;
    delayMicroseconds(1200);
  }

  stopMotor();
  Serial.println("  Motor OK!\n");
}

void testSensor() {
  Serial.println("\n[TESTE SENSOR HC-SR04]");
  Serial.println("========================================");
  Serial.printf("  TRIG_PIN: GPIO %d\n", TRIG_PIN);
  Serial.printf("  ECHO_PIN: GPIO %d\n", ECHO_PIN);
  Serial.printf("  Dist CHEIO: %d cm\n", sensorDistFull);
  Serial.printf("  Dist VAZIO: %d cm\n", sensorDistEmpty);
  Serial.println("========================================");
  Serial.println("  Testando sensor (5 amostras)...\n");

  float level = readFoodLevel();

  Serial.println("========================================");
  if (level < 0) {
    Serial.println("  RESULTADO: SENSOR FALHOU!");
    Serial.println("  Verifique:");
    Serial.println("  - HC-SR04 precisa de 5V (nao 3.3V)");
    Serial.println("  - Conexoes TRIG e ECHO");
  } else if (level == 0) {
    Serial.println("  RESULTADO: 0% - Reservatorio VAZIO");
    Serial.println("  (ou sensor muito longe da racao)");
    Serial.printf("  Ajuste a distancia de vazio no app se > %d cm\n", sensorDistEmpty);
  } else if (level == 100) {
    Serial.println("  RESULTADO: 100% - Reservatorio CHEIO");
  } else {
    Serial.printf("  RESULTADO: %.0f%% - OK!\n", level);
  }
  Serial.println("========================================\n");
}

void setup() {
  Serial.begin(115200);
  delay(500);

  bootCount++;

  Serial.println("\n");
  Serial.println("========================================");
  Serial.println("  PETFEEDER - DEEP SLEEP INTELIGENTE");
  Serial.println("========================================");
  Serial.printf("Boot #%d\n", bootCount);

  setupPins();
  loadConfig();
  checkResetButton();

  // Verifica motivo do wakeup
  esp_sleep_wakeup_cause_t wakeup_reason = esp_sleep_get_wakeup_cause();

  switch (wakeup_reason) {
    case ESP_SLEEP_WAKEUP_TIMER:
      Serial.println("[WAKEUP] Timer - alimentacao ou sync");
      handleTimerWakeup();
      return;

    default:
      Serial.println("[BOOT] Normal");
      Serial.println("\n========== TESTES DE HARDWARE ==========");
      testMotor();   // Testa motor no boot
      testSensor();  // Testa sensor no boot
      Serial.println("=========================================\n");
      handleNormalBoot();
      return;
  }
}

void handleTimerWakeup() {
  // Conecta WiFi
  if (!connectWiFi()) {
    Serial.println("[OFFLINE] Usando horarios salvos");
  } else {
    syncTime();  // Sincroniza hora via NTP (GMT-3)
  }

  // Verifica se e hora de alimentar
  checkScheduledFeeding();

  // Sync se necessario
  if (wifiConnected) {
    // Garante registro/segredo (idempotente: sai na hora se ja houver segredo).
    // Necessario caso o segredo tenha sido limpo por uma resposta 401/404.
    registerDevice();

    // Envia alimentacoes pendentes (feitas offline)
    sendPendingFeeds();

    static unsigned long lastSync = 0;
    if (bootCount % 12 == 0) {  // Sync a cada ~12 wakeups
      fetchSchedules();
    }
    sendStatus();
    checkCommands();
  }

  // Volta a dormir
  scheduleNextWakeup();
}

void handleNormalBoot() {
  // Nao configurado? Inicia portal
  if (savedSSID.length() == 0) {
    Serial.println("[CONFIG] Nao configurado");
    startConfigMode();
    return;
  }

  // Tenta conectar WiFi
  if (!connectWiFi()) {
    Serial.println("[ERRO] WiFi falhou");
    if (scheduleCount > 0) {
      Serial.println("[OFFLINE] Usando horarios salvos");
      scheduleNextWakeup();
    } else {
      Serial.println("[ERRO] Sem WiFi e sem horarios. Reiniciando portal...");
      clearConfig();
      ESP.restart();
    }
    return;
  }

  // Sincroniza horário via NTP
  if (!syncTime()) {
    Serial.println("[AVISO] Continuando sem hora sincronizada");
  }

  // Registra dispositivo
  registerDevice();

  // Envia alimentacoes pendentes (feitas offline)
  sendPendingFeeds();

  // Busca horarios
  fetchSchedules();

  // Verifica comandos
  checkCommands();

  // Log detalhado antes da decisão
  Serial.println("\n========================================");
  Serial.println("    DECISAO DE MODO");
  Serial.println("========================================");
  Serial.printf("scheduleCount: %d\n", scheduleCount);
  Serial.printf("powerSaveEnabled: %s\n", powerSaveEnabled ? "true (Deep Sleep)" : "false (Polling)");

  // Decide: Deep Sleep ou polling continuo
  if (scheduleCount > 0 && powerSaveEnabled) {
    Serial.println("\n>>> DECISAO: Deep Sleep (horarios + economia ON)");
    Serial.println("[SLEEP] Ativando modo economia (Deep Sleep)...");
    sendStatus();  // Envia status ANTES de dormir
    scheduleNextWakeup();
  } else if (scheduleCount > 0 && !powerSaveEnabled) {
    Serial.println("\n>>> DECISAO: Modo Ativo (horarios + economia OFF)");
    Serial.println("[ATIVO] Modo economia DESATIVADO - polling continuo");
    startActiveMode();  // startActiveMode já envia status via checkScheduledFeeding
  } else {
    Serial.println("\n>>> DECISAO: Aguardando (sem horarios)");
    startWaitingMode();
  }
}

// ==================== LOOP ====================

void loop() {
  // Modo configuracao (captive portal)
  if (configMode) {
    dnsServer.processNextRequest();
    webServer.handleClient();

    static unsigned long lastBlink = 0;
    if (millis() - lastBlink > 200) {
      digitalWrite(LED_PIN, !digitalRead(LED_PIN));
      lastBlink = millis();
    }
    return;
  }

  // Modo aguardando configuracao de horarios
  if (waitingForSchedules) {
    webServer.handleClient();

    // LED pisca devagar
    static unsigned long lastBlink = 0;
    if (millis() - lastBlink > 1000) {
      digitalWrite(LED_PIN, !digitalRead(LED_PIN));
      lastBlink = millis();
    }

    // Polling rapido de comandos (5s) para calibracao/teste mesmo antes de cadastrar horarios
    static unsigned long lastWaitingCmdPoll = 0;
    if (millis() - lastWaitingCmdPoll > COMMAND_POLL_INTERVAL_MS) {
      lastWaitingCmdPoll = millis();
      checkCommands();
      if (scheduleCount > 0) {
        waitingForSchedules = false;
        if (powerSaveEnabled) {
          scheduleNextWakeup();
        } else {
          startActiveMode();
        }
        return;
      }
    }

    // Polling periodico de horarios e status (30s)
    if (millis() - lastPollTime > POLL_INTERVAL_MS) {
      lastPollTime = millis();
      Serial.println("\n[POLL] Verificando horarios...");

      if (fetchSchedules() && scheduleCount > 0) {
        Serial.println("[OK] Horarios encontrados!");
        waitingForSchedules = false;

        // Decide baseado no power_save
        if (powerSaveEnabled) {
          scheduleNextWakeup();
        } else {
          startActiveMode();
        }
        return;
      } else {
        Serial.println("[AGUARDANDO] Configure os horarios pelo site");
      }

      sendStatus();
      if (pendingFeedCount > 0) sendPendingFeeds();
    }
    return;
  }

  // Modo ativo (power_save = false): polling continuo + verifica horarios
  if (activeMode) {
    webServer.handleClient();

    // LED aceso fixo indica modo ativo
    digitalWrite(LED_PIN, HIGH);

    // Debug: mostrar que está no activeMode (a cada 10s)
    static unsigned long lastDebug = 0;
    if (millis() - lastDebug > 10000) {
      lastDebug = millis();
      Serial.printf("[ACTIVE] Loop ativo - millis=%lu, lastPoll=%lu, diff=%lu\n",
                    millis(), lastPollTime, millis() - lastPollTime);
    }

    // Verifica horarios a cada minuto
    if (millis() - lastScheduleCheck > SCHEDULE_CHECK_INTERVAL_MS) {
      lastScheduleCheck = millis();
      Serial.println("[SCHEDULE] Verificando horarios programados...");
      checkScheduledFeeding();
    }

    // Polling de comandos a cada 5s para resposta rapida
    if (millis() - lastPollTime > COMMAND_POLL_INTERVAL_MS) {
      lastPollTime = millis();
      Serial.println("[POLL] Verificando comandos...");

      checkCommands();

      // Reenvia alimentacoes feitas offline. O modo ativo e o padrao
      // (powerSave=false), e antes so o boot/deep-sleep esvaziava a fila —
      // com o servidor fora do ar, os registros eram perdidos em silencio.
      if (pendingFeedCount > 0) sendPendingFeeds();

      // Sync periodico (a cada 5 min)
      static int pollCount = 0;
      pollCount++;
      if (pollCount >= 60) {  // 60 * 5s = 5 min
        pollCount = 0;
        fetchSchedules();
        sendStatus();

        // Se power_save foi ativado no site, muda para Deep Sleep
        if (powerSaveEnabled) {
          Serial.println("[CONFIG] Modo economia ativado! Mudando para Deep Sleep...");
          activeMode = false;
          scheduleNextWakeup();
          return;
        }
      }
    }
    return;
  }

  // Modo normal nao deveria chegar aqui (usa Deep Sleep)
  delay(1000);
}
