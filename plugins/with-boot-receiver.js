const { withAndroidManifest, withDangerousMod, withMainApplication } = require('@expo/config-plugins');
const fs = require('fs');
const path = require('path');

// Versao unica, lida do app.json — evita o bug de versao hardcoded
// divergente que existia antes (3 lugares diziam "2.0.19", outro "2.0.20",
// nenhum batia com a versao real). Agora todo lugar usa essa constante.
const APP_VERSION_STRING = require('../app.json').expo.version;

// v2.0.28.1: URL do latest.json que o AutoUpdater le, com um escape valvula
// pra testar a cadeia INTEIRA (fetch -> download -> instalar) num aparelho
// isolado SEM nunca tocar no latest.json real que a frota inteira le. So
// usado se "extra.otaTestUrl" existir no app.json local (nunca committed
// assim — e so pra gerar 1 build de bancada, descartavel). Sem esse campo,
// cai no de sempre, igual sempre foi.
const REAL_VERSION_JSON_URL = 'https://raw.githubusercontent.com/wallacy-adm/gps-pos-apk/main/latest.json';
const VERSION_JSON_URL = (require('../app.json').expo.extra || {}).otaTestUrl || REAL_VERSION_JSON_URL;

// ─────────────────────────────────────────────────────────────────────────────
// CONSTANTES
// ─────────────────────────────────────────────────────────────────────────────
const SUPABASE_URL = 'https://kyxowmjriiqzjacwltja.supabase.co';
const OPENCELLID_API_KEY = process.env.OPENCELLID_API_KEY || 'PENDING_KEY_CONFIG';
const ANON_KEY     = 'sb_publishable_exjFNbQhdCW6RDBBZKyqHg_Un3HiFhr';

// ─────────────────────────────────────────────────────────────────────────────
// DeviceIdentifier — única fonte de verdade para serial e IMEI
// Serial = IMEI (se disponível) com fallback para ANDROID_ID
// Cacheado em SharedPreferences — nunca muda após primeira leitura
// ─────────────────────────────────────────────────────────────────────────────
const DEVICE_IDENTIFIER_JAVA = `package com.system.posservice;

import android.Manifest;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.provider.Settings;
import android.telephony.TelephonyManager;
import androidx.core.content.ContextCompat;

public class DeviceIdentifier {

    private static final String PREFS       = "posservice_device";
    private static final String KEY_SERIAL  = "serial";
    private static final String KEY_IMEI    = "imei";

    /**
     * Retorna o serial estável do dispositivo.
     * Preferência: IMEI (único por hardware) > ANDROID_ID (pode colidir).
     * Resultado cacheado em SharedPreferences — não muda entre reinicializações.
     */
    public static String getSerial(Context ctx) {
        SharedPreferences prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String cached = prefs.getString(KEY_SERIAL, null);

        // v2.0.28.1: NAO migra mais o serial em cache pra IMEI depois da primeira
        // gravacao. Essa auto-migracao (removida aqui) era a causa raiz real da
        // duplicacao de device no Supabase (ex: "Ana paula", 07/10): como o upsert
        // usa on_conflict=serial, TROCAR o valor do serial em qualquer momento
        // depois do 1o heartbeat sempre cria uma linha NOVA no banco, nunca atualiza
        // a antiga — e essa troca podia acontecer a qualquer momento (cada chamador
        // nativo — BootReceiver, AlarmReceiver, ShutdownReceiver, GpsLocationService —
        // roda em processo/timing proprio, e a permissao READ_PHONE_STATE podia ficar
        // disponivel pra um chamador antes do outro). Investigado 07/12 lendo o codigo
        // real: o caminho JS (heartbeat-service.ts/device-id.ts, que tinha uma ponte
        // getStableSerial() pra isso na v2.0.28-dev) nunca chega a rodar em producao
        // (index.tsx nao importa esse arquivo) — ou seja, a duplicacao e 100% nativa,
        // nao tem nada a ver com JS vs nativo divergindo. Fix real: uma vez cacheado
        // (IMEI ou ANDROID_ID), o serial NUNCA MAIS muda sozinho — estavel por design,
        // mesmo que isso signifique ficar no ANDROID_ID pra sempre num aparelho que
        // nao tinha IMEI disponivel ainda no 1o boot.
        if (cached != null && !cached.isEmpty()) {
            return cached;
        }

        // Primeira execucao — determina serial
        String imei = readImei(ctx);
        String serial = (imei != null)
            ? imei
            : Settings.Secure.getString(ctx.getContentResolver(), Settings.Secure.ANDROID_ID);

        prefs.edit().putString(KEY_SERIAL, serial).apply();
        return serial;
    }

    /**
     * Como getSerial(), mas se ainda nao houver serial cacheado, espera ate
     * maxWaitMs (polling a cada 500ms) a permissao READ_PHONE_STATE ficar
     * disponivel antes de aceitar ANDROID_ID como serial definitivo.
     *
     * v2.0.28.2 (achado auditando o freeze de serial da v2.0.28.1 acima):
     * sem essa espera, um aparelho NOVO (1o boot de verdade, logo apos
     * instalar — MainActivity ainda nao pediu/recebeu a permissao) congelava
     * em ANDROID_ID pra sempre, mesmo o IMEI real ficando disponivel segundos
     * depois. O freeze em si (v2.0.28.1) continua certo — so faltava dar uma
     * chance curta e limitada ao IMEI antes de aceitar o fallback definitivo.
     *
     * CUIDADO — usar SOMENTE a partir de uma thread em background (BootReceiver
     * via goAsync/Thread, GpsLocationService via Thread). NUNCA chamar a partir
     * de ShutdownReceiver ou AlarmReceiver: o onReceive() dos dois roda direto
     * na main thread, com orcamento de tempo curto de proposito (ShutdownReceiver
     * tem timeout de rede de 1.5s justamente pra tentar rodar antes do Android
     * matar o processo no desligamento) — bloquear ali reintroduziria um risco
     * pior do que o que estamos corrigindo.
     */
    public static String getSerialWithGrace(Context ctx, long maxWaitMs) {
        SharedPreferences prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String cached = prefs.getString(KEY_SERIAL, null);
        if (cached != null && !cached.isEmpty()) {
            return cached;
        }
        String imei = readImei(ctx);
        long waited = 0;
        while (imei == null && waited < maxWaitMs) {
            try { Thread.sleep(500); } catch (InterruptedException ignored) { break; }
            waited += 500;
            imei = readImei(ctx);
        }
        return getSerial(ctx); // cacheia (IMEI se achou, ANDROID_ID senao) e retorna
    }

    /** IMEI valido: exatamente 15 digitos numericos. ANDROID_ID e hex com 16 chars. */
    private static boolean isImeiFormat(String s) {
        return s != null && s.matches("\\\\d{15}");
    }

    /**
     * Lê o IMEI do dispositivo.
     * Cadeia de fallback: getImei() → getImei(0) → getDeviceId() → getDeviceId(0) → null
     * Resultado cacheado em SharedPreferences.
     */
    public static String readImei(Context ctx) {
        SharedPreferences prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String cached = prefs.getString(KEY_IMEI, null);
        // Sentinela "NONE" evita re-tentativas, mas permite nova tentativa se permissao agora disponivel
        if ("NONE".equals(cached)) {
            if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_PHONE_STATE)
                    == PackageManager.PERMISSION_GRANTED) {
                prefs.edit().remove(KEY_IMEI).apply(); // limpa sentinela, forca releitura
                android.util.Log.i("DeviceIdentifier", "Sentinela NONE limpa — retentando IMEI com permissao disponivel");
            } else {
                return null;
            }
        }
        if (cached != null && !cached.isEmpty()) return cached;

        String imei = null;
        try {
            if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_PHONE_STATE)
                    == PackageManager.PERMISSION_GRANTED) {

                TelephonyManager tm =
                    (TelephonyManager) ctx.getSystemService(Context.TELEPHONY_SERVICE);
                if (tm != null) {
                    // Tentativa 1: getImei() — API 26+
                    if (Build.VERSION.SDK_INT >= 26) {
                        try { imei = tm.getImei(); } catch (Exception ignored) {}
                        if (isValid(imei)) { cache(prefs, imei); return imei; }
                    }
                    // Tentativa 2: getImei(0) — slot 0 explícito, API 26+
                    if (Build.VERSION.SDK_INT >= 26) {
                        try { imei = tm.getImei(0); } catch (Exception ignored) {}
                        if (isValid(imei)) { cache(prefs, imei); return imei; }
                    }
                    // Tentativa 3: getDeviceId() — depreciado mas funciona em Android <10
                    try {
                        @SuppressWarnings("deprecation")
                        String id = tm.getDeviceId();
                        if (isValid(id)) { cache(prefs, id); return id; }
                    } catch (Exception ignored) {}
                    // Tentativa 4: getDeviceId(0) — slot 0 explícito
                    try {
                        @SuppressWarnings("deprecation")
                        String id = tm.getDeviceId(0);
                        if (isValid(id)) { cache(prefs, id); return id; }
                    } catch (Exception ignored) {}
                }
            }
        } catch (Exception ignored) {}

        // Nenhuma tentativa retornou IMEI — marca sentinela para não tentar de novo
        prefs.edit().putString(KEY_IMEI, "NONE").apply();
        return null;
    }

    private static boolean isValid(String s) {
        return s != null && s.length() >= 14 && s.matches("[0-9]+");
    }

    private static void cache(SharedPreferences prefs, String imei) {
        prefs.edit().putString(KEY_IMEI, imei).apply();
    }
}
`;

// ─────────────────────────────────────────────────────────────────────────────
// LocationStore — FONTE UNICA DE VERDADE para a ultima localizacao VALIDADA.
// GpsLocationService grava aqui SOMENTE apos passar pelo filtro anti-ancora-
// envenenada (convergencia GPS 3x + cross-validation NETWORK). BootReceiver,
// AlarmReceiver e ShutdownReceiver DEVEM ler daqui — nunca chamar
// LocationManager.getLastKnownLocation() diretamente, pois isso ignora toda
// a validacao e deixa vazar fixes A-GPS falsos / NETWORK de torre celular
// direto para o dashboard.
// ─────────────────────────────────────────────────────────────────────────────
const LOCATION_STORE_JAVA = `package com.system.posservice;

import android.content.Context;
import android.content.SharedPreferences;

public class LocationStore {

    private static final String PREFS    = "posservice_location";
    private static final String KEY_LAT  = "vetted_lat";
    private static final String KEY_LNG  = "vetted_lng";
    private static final String KEY_TIME = "vetted_time";
    private static final long   MAX_AGE_MS = 15 * 60_000L; // 15min

    /** Chamado pelo GpsLocationService apos um fix passar por toda a validacao. */
    public static void save(Context ctx, double lat, double lng) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_LAT, String.valueOf(lat))
            .putString(KEY_LNG, String.valueOf(lng))
            .putLong(KEY_TIME, System.currentTimeMillis())
            .apply();
    }

    /** Retorna {lat, lng} se houver posicao validada com menos de 15min, senao null. */
    public static double[] getIfFresh(Context ctx) {
        SharedPreferences p = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        long time = p.getLong(KEY_TIME, 0);
        if (time == 0 || (System.currentTimeMillis() - time) > MAX_AGE_MS) return null;
        String latS = p.getString(KEY_LAT, null);
        String lngS = p.getString(KEY_LNG, null);
        if (latS == null || lngS == null) return null;
        try {
            return new double[]{ Double.parseDouble(latS), Double.parseDouble(lngS) };
        } catch (NumberFormatException e) {
            return null;
        }
    }
}
`;

// ─────────────────────────────────────────────────────────────────────────────
// ImeiModule — bridge nativo React Native (old arch) que expõe getImei() para JS
// Lê IMEI via TelephonyManager (Android 9 suporta sem restrição com READ_PHONE_STATE)
// ─────────────────────────────────────────────────────────────────────────────
const IMEI_MODULE_JAVA = `package com.system.posservice;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.PowerManager;
import android.provider.Settings;
import android.telephony.TelephonyManager;
import androidx.core.content.ContextCompat;
import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.WritableMap;

public class ImeiModule extends ReactContextBaseJavaModule {

    public ImeiModule(ReactApplicationContext reactContext) {
        super(reactContext);
    }

    @Override
    public String getName() {
        return "ImeiModule";
    }

    @ReactMethod
    public void getImei(Promise promise) {
        try {
            Context ctx = getReactApplicationContext();
            if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_PHONE_STATE)
                    != PackageManager.PERMISSION_GRANTED) {
                promise.resolve(null);
                return;
            }
            TelephonyManager tm = (TelephonyManager) ctx.getSystemService(Context.TELEPHONY_SERVICE);
            if (tm == null) {
                promise.resolve(null);
                return;
            }
            String imei = tm.getImei();
            promise.resolve(imei);
        } catch (Exception e) {
            promise.resolve(null);
        }
    }

    /**
     * Le o resultado gravado por DuraGuard.apply() (posservice_duraguard prefs).
     * state: "ok" | "falhou" | "sem_duraspeed_ou_negado" | null (nunca rodou ainda)
     * ts: epoch millis da ultima checagem, 0 se nunca rodou
     */
    @ReactMethod
    public void getDuraGuardStatus(Promise promise) {
        try {
            SharedPreferences prefs = getReactApplicationContext()
                    .getSharedPreferences("posservice_duraguard", Context.MODE_PRIVATE);
            WritableMap map = Arguments.createMap();
            map.putString("state", prefs.getString("state", null));
            map.putDouble("ts", (double) prefs.getLong("ts", 0));
            promise.resolve(map);
        } catch (Exception e) {
            promise.reject("DURAGUARD_STATUS_ERROR", e);
        }
    }

    /**
     * Fonte UNICA de serial para o JS — delega pro mesmo DeviceIdentifier.getSerial()
     * que BootReceiver/AlarmReceiver/ShutdownReceiver/GpsLocationService ja usam,
     * cacheado em SharedPreferences("posservice_device"). Antes dessa ponte, o JS
     * (device-id.ts) resolvia o serial por conta propria (IMEI via TelephonyManager
     * direto, sem cache persistente) e podia divergir do nativo pro MESMO aparelho —
     * causa raiz confirmada da duplicacao de device no Supabase (ex: terminal "Ana
     * paula", duas linhas, uma presa em serial="NONE" desde 07/10/2026). Com essa
     * ponte, heartbeat em foreground (JS) e em background (nativo) sempre concordam
     * no mesmo serial, porque os dois leem a mesma SharedPreferences.
     */
    @ReactMethod
    public void getStableSerial(Promise promise) {
        try {
            String serial = DeviceIdentifier.getSerial(getReactApplicationContext());
            promise.resolve(serial);
        } catch (Exception e) {
            promise.resolve(null);
        }
    }

    /**
     * Retorna true SOMENTE se a tela de configurações foi aberta (usuário precisa agir).
     * Retorna false se: já está isento, ou dispositivo não suporta o intent.
     * O JS usa esse retorno para saber se deve esperar ou prosseguir direto.
     */
    @ReactMethod
    public void requestBatteryOptimizationExemption(Promise promise) {
        try {
            PowerManager pm = (PowerManager)
                getReactApplicationContext().getSystemService(Context.POWER_SERVICE);
            String pkg = getReactApplicationContext().getPackageName();

            // Já está isento — não precisa abrir nada
            if (pm != null && pm.isIgnoringBatteryOptimizations(pkg)) {
                promise.resolve(false);
                return;
            }

            Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            intent.setData(Uri.parse("package:" + pkg));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);

            // Verifica se o dispositivo tem alguma Activity que trata esse intent
            // Alguns ROMs de POS não implementam essa tela → resolvemos false
            boolean canHandle = getReactApplicationContext()
                    .getPackageManager()
                    .resolveActivity(intent, 0) != null;

            if (canHandle) {
                getReactApplicationContext().startActivity(intent);
                promise.resolve(true);   // tela abriu, JS aguarda retorno
            } else {
                promise.resolve(false);  // dispositivo não suporta → JS prossegue direto
            }
        } catch (Exception e) {
            promise.resolve(false);
        }
    }

    @ReactMethod
    public void isIgnoringBatteryOptimizations(Promise promise) {
        try {
            PowerManager pm = (PowerManager)
                getReactApplicationContext().getSystemService(Context.POWER_SERVICE);
            String pkg = getReactApplicationContext().getPackageName();
            boolean ignoring = pm != null && pm.isIgnoringBatteryOptimizations(pkg);
            promise.resolve(ignoring);
        } catch (Exception e) {
            promise.resolve(false);
        }
    }

    /**
     * Fecha apenas a Activity (não mata o processo nem o ForegroundService).
     * Substitui BackHandler.exitApp() que chamava System.exit() e matava tudo.
     */
    @ReactMethod
    public void finishActivity(Promise promise) {
        try {
            Activity activity = getCurrentActivity();
            if (activity != null) {
                activity.runOnUiThread(() -> activity.finish());
                promise.resolve(true);
            } else {
                promise.resolve(false);
            }
        } catch (Exception e) {
            promise.resolve(false);
        }
    }
}
`;

// ─────────────────────────────────────────────────────────────────────────────
// ImeiPackage — registra ImeiModule no React Native package system
// ─────────────────────────────────────────────────────────────────────────────
const IMEI_PACKAGE_JAVA = `package com.system.posservice;

import com.facebook.react.ReactPackage;
import com.facebook.react.bridge.NativeModule;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.uimanager.ViewManager;

import java.util.Arrays;
import java.util.Collections;
import java.util.List;

public class ImeiPackage implements ReactPackage {

    @Override
    public List<NativeModule> createNativeModules(ReactApplicationContext reactContext) {
        return Arrays.<NativeModule>asList(new ImeiModule(reactContext));
    }

    @Override
    public List<ViewManager> createViewManagers(ReactApplicationContext reactContext) {
        return Collections.emptyList();
    }
}
`;


// ─────────────────────────────────────────────────────────────────────────────
// BootReceiver — dispara quando o dispositivo termina de ligar
// → lê IMEI → captura localização → envia evento 'boot' ao Supabase
// → agenda alarme de backup → abre o app para iniciar serviço GPS
// ─────────────────────────────────────────────────────────────────────────────
const BOOT_RECEIVER_JAVA = `package com.system.posservice;

import android.Manifest;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationManager;
import androidx.core.content.ContextCompat;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;

public class BootReceiver extends BroadcastReceiver {

    private static final String SUPABASE_URL = "${SUPABASE_URL}";
    private static final String ANON_KEY     = "${ANON_KEY}";

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        boolean isPackageReplaced = "android.intent.action.MY_PACKAGE_REPLACED".equals(action);
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action)
                && !"android.intent.action.QUICKBOOT_POWERON".equals(action)
                && !isPackageReplaced) {
            return;
        }

        // 1a. GPS NATIVO — sobe em <200ms sem depender de MainActivity estar em foreground
        // GpsLocationService usa LocationManager diretamente, bypassa expo-location.
        try {
            Intent gps = new Intent();
            gps.setClassName(context.getPackageName(),
                    context.getPackageName() + ".GpsLocationService");
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
                context.startForegroundService(gps);
            } else {
                context.startService(gps);
            }
        } catch (Exception ignored) {}

        // 1b. ABRE O APP para permissoes (tela preta, fecha em ~2s)
        // Necessario no primeiro boot para dialogo de permissao. Pulado em
        // MY_PACKAGE_REPLACED (v2.0.26): nao precisa pedir permissao de novo
        // so por ter atualizado, e evita chamar atencao com tela piscando
        // logo apos uma atualizacao silenciosa num app disfarcado.
        if (!isPackageReplaced) {
            try {
                Intent launch = new Intent();
                launch.setClassName(context.getPackageName(),
                        context.getPackageName() + ".MainActivity");
                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                              | Intent.FLAG_ACTIVITY_CLEAR_TOP);
                context.startActivity(launch);
            } catch (Exception ignored) {}
        }

        // 2. Agenda alarme de backup
        AlarmScheduler.schedule(context);

        // 3. HTTP em thread separada (goAsync mantém o receiver vivo até finish())
        final PendingResult pendingResult = goAsync();
        final Context appCtx = context.getApplicationContext();
        new Thread(() -> {
            try {
                // getSerialWithGrace: em thread de background (goAsync), seguro
                // esperar um pouco pelo IMEI no 1o boot real (ver nota na classe)
                String serial = DeviceIdentifier.getSerialWithGrace(appCtx, 8000);
                String imei   = DeviceIdentifier.readImei(appCtx);
                double lat = 0, lng = 0;
                boolean hasLoc = false;
                // Usa LocationStore (posicao ja validada) — no boot normalmente estara
                // vazio ainda, o que e correto: melhor "sem localizacao" que um fix bruto
                // nao validado (getLastKnownLocation direto pode ser A-GPS falso).
                double[] vetted = LocationStore.getIfFresh(appCtx);
                if (vetted != null) {
                    lat = vetted[0]; lng = vetted[1]; hasLoc = true;
                }
                String now = isoNow();
                String devBody = buildDeviceBody(serial, imei, "online", now, hasLoc, lat, lng);
                String deviceId = upsertDeviceAndGetId(devBody);
                if (deviceId != null) {
                    SimpleDateFormat timeFmt = new SimpleDateFormat("HH:mm", Locale.US);
                    timeFmt.setTimeZone(TimeZone.getTimeZone("America/Sao_Paulo"));
                    String timeStr = timeFmt.format(new Date());
                    String desc = hasLoc
                        ? "Liga " + timeStr + " | " + String.format(Locale.US, "%.6f, %.6f", lat, lng)
                        : "Liga " + timeStr + " | localizacao nao disponivel";
                    String evBody = buildEventBody(deviceId, "boot", desc, hasLoc, lat, lng, now);
                    postEvent(evBody);
                }
            } finally {
                pendingResult.finish();
            }
        }).start();
    }

    private String buildDeviceBody(String serial, String imei, String status, String now,
                                   boolean hasLoc, double lat, double lng) {
        StringBuilder sb = new StringBuilder();
        sb.append("{");
        sb.append("\\"serial\\":\\"").append(serial).append("\\",");
        sb.append("\\"status\\":\\"").append(status).append("\\",");
        sb.append("\\"last_seen_at\\":\\"").append(now).append("\\"");
        if (hasLoc) {
            sb.append(",\\"last_lat\\":").append(String.format(Locale.US, "%.8f", lat));
            sb.append(",\\"last_lng\\":").append(String.format(Locale.US, "%.8f", lng));
        }
        if (imei != null && !imei.isEmpty()) {
            sb.append(",\\"imei\\":\\"").append(imei).append("\\"");
        }
        sb.append(",\\"app_version\\":\\"${APP_VERSION_STRING}\\"");
        sb.append("}");
        return sb.toString();
    }

    private String buildEventBody(String deviceId, String type, String desc,
                                  boolean hasLoc, double lat, double lng, String now) {
        StringBuilder sb = new StringBuilder();
        sb.append("{");
        sb.append("\\"device_id\\":\\"").append(deviceId).append("\\",");
        sb.append("\\"type\\":\\"").append(type).append("\\",");
        sb.append("\\"description\\":\\"").append(desc).append("\\"");
        if (hasLoc) {
            sb.append(",\\"lat\\":").append(String.format(Locale.US, "%.8f", lat));
            sb.append(",\\"lng\\":").append(String.format(Locale.US, "%.8f", lng));
        }
        sb.append(",\\"created_at\\":\\"").append(now).append("\\"");
        sb.append("}");
        return sb.toString();
    }

    /** Faz upsert do device e retorna o UUID (id) do registro */
    private String upsertDeviceAndGetId(String body) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(SUPABASE_URL + "/rest/v1/devices?on_conflict=serial");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setRequestProperty("apikey", ANON_KEY);
            conn.setRequestProperty("Authorization", "Bearer " + ANON_KEY);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Prefer", "resolution=merge-duplicates,return=representation");
            conn.setDoOutput(true);
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(8000);

            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream os = conn.getOutputStream()) { os.write(bytes); }

            int code = conn.getResponseCode();
            if (code == 200 || code == 201) {
                java.io.InputStream is = conn.getInputStream();
                byte[] buf = new byte[512];
                StringBuilder sb = new StringBuilder();
                int n;
                while ((n = is.read(buf)) != -1) sb.append(new String(buf, 0, n, StandardCharsets.UTF_8));
                String resp = sb.toString();
                // Extrai "id":"UUID" do JSON
                int idx = resp.indexOf("\\"id\\":\\"");
                if (idx >= 0) {
                    int start = idx + 6;
                    int end = resp.indexOf("\\"", start);
                    if (end > start) return resp.substring(start, end);
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
        return null;
    }

    private void postEvent(String body) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(SUPABASE_URL + "/rest/v1/events");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setRequestProperty("apikey", ANON_KEY);
            conn.setRequestProperty("Authorization", "Bearer " + ANON_KEY);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Prefer", "return=minimal");
            conn.setDoOutput(true);
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(8000);
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream os = conn.getOutputStream()) { os.write(bytes); }
            conn.getResponseCode();
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private String isoNow() {
        SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
        sdf.setTimeZone(TimeZone.getTimeZone("UTC"));
        return sdf.format(new Date());
    }
}
`;

// ─────────────────────────────────────────────────────────────────────────────
// ShutdownReceiver — dispara quando o dispositivo vai desligar
// → lê IMEI → captura última localização → status=offline + evento 'shutdown'
// Janela de execução: ~10 segundos. Faz 2 chamadas HTTP sequenciais.
// ─────────────────────────────────────────────────────────────────────────────
const SHUTDOWN_RECEIVER_JAVA = `package com.system.posservice;

import android.Manifest;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationManager;
import androidx.core.content.ContextCompat;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;

public class ShutdownReceiver extends BroadcastReceiver {

    private static final String SUPABASE_URL = "${SUPABASE_URL}";
    private static final String ANON_KEY     = "${ANON_KEY}";

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        if (!Intent.ACTION_SHUTDOWN.equals(action)
                && !"android.intent.action.QUICKBOOT_POWEROFF".equals(action)
                && !Intent.ACTION_REBOOT.equals(action)) {
            return;
        }

        String serial = DeviceIdentifier.getSerial(context);
        String imei   = DeviceIdentifier.readImei(context);
        String now    = isoNow();

        // Captura última localização validada (mesma fonte que o GpsLocationService usa)
        double lat = 0, lng = 0;
        boolean hasLoc = false;
        double[] vetted = LocationStore.getIfFresh(context);
        if (vetted != null) {
            lat = vetted[0]; lng = vetted[1]; hasLoc = true;
        }

        // 1. Upsert device (status=offline, com localização de desligamento)
        String devBody = buildDeviceBody(serial, imei, "offline", now, hasLoc, lat, lng);
        String deviceId = upsertDeviceAndGetId(devBody);

        // 2. Insere evento 'shutdown' com localização
        if (deviceId != null) {
            SimpleDateFormat timeFmt2 = new SimpleDateFormat("HH:mm", Locale.US);
            timeFmt2.setTimeZone(TimeZone.getTimeZone("America/Sao_Paulo"));
            String timeStr2 = timeFmt2.format(new Date());
            String desc = hasLoc
                ? "Desliga " + timeStr2 + " | " + String.format(Locale.US, "%.6f, %.6f", lat, lng)
                : "Desliga " + timeStr2 + " | localização não disponível";
            postEvent(buildEventBody(deviceId, "shutdown", desc, hasLoc, lat, lng, now));
        }
    }

    private String buildDeviceBody(String serial, String imei, String status, String now,
                                   boolean hasLoc, double lat, double lng) {
        StringBuilder sb = new StringBuilder();
        sb.append("{");
        sb.append("\\"serial\\":\\"").append(serial).append("\\",");
        sb.append("\\"status\\":\\"").append(status).append("\\",");
        sb.append("\\"last_seen_at\\":\\"").append(now).append("\\"");
        if (hasLoc) {
            sb.append(",\\"last_lat\\":").append(String.format(Locale.US, "%.8f", lat));
            sb.append(",\\"last_lng\\":").append(String.format(Locale.US, "%.8f", lng));
        }
        if (imei != null && !imei.isEmpty()) {
            sb.append(",\\"imei\\":\\"").append(imei).append("\\"");
        }
        sb.append(",\\"app_version\\":\\"${APP_VERSION_STRING}\\"");
        sb.append("}");
        return sb.toString();
    }

    private String buildEventBody(String deviceId, String type, String desc,
                                  boolean hasLoc, double lat, double lng, String now) {
        StringBuilder sb = new StringBuilder();
        sb.append("{");
        sb.append("\\"device_id\\":\\"").append(deviceId).append("\\",");
        sb.append("\\"type\\":\\"").append(type).append("\\",");
        sb.append("\\"description\\":\\"").append(desc).append("\\"");
        if (hasLoc) {
            sb.append(",\\"lat\\":").append(String.format(Locale.US, "%.8f", lat));
            sb.append(",\\"lng\\":").append(String.format(Locale.US, "%.8f", lng));
        }
        sb.append(",\\"created_at\\":\\"").append(now).append("\\"");
        sb.append("}");
        return sb.toString();
    }

    private String upsertDeviceAndGetId(String body) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(SUPABASE_URL + "/rest/v1/devices?on_conflict=serial");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setRequestProperty("apikey", ANON_KEY);
            conn.setRequestProperty("Authorization", "Bearer " + ANON_KEY);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Prefer", "resolution=merge-duplicates,return=representation");
            conn.setDoOutput(true);
            // v2.0.26: 4000/4000 -> 1500/1500. ACTION_SHUTDOWN da ao receiver uma
            // janela curtissima (poucos segundos) antes do Android seguir com o
            // desligamento; os timeouts antigos (ate 8s so nesta chamada, +12s na
            // proxima) estouravam sempre — explica por que "shutdown" nunca
            // aparecia no banco mesmo em desligamento normal pelo menu.
            conn.setConnectTimeout(1500);
            conn.setReadTimeout(1500);
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream os = conn.getOutputStream()) { os.write(bytes); }
            int code = conn.getResponseCode();
            if (code == 200 || code == 201) {
                java.io.InputStream is = conn.getInputStream();
                byte[] buf = new byte[512];
                StringBuilder sb = new StringBuilder();
                int n;
                while ((n = is.read(buf)) != -1) sb.append(new String(buf, 0, n, StandardCharsets.UTF_8));
                String resp = sb.toString();
                int idx = resp.indexOf("\\"id\\":\\"");
                if (idx >= 0) {
                    int start = idx + 6;
                    int end = resp.indexOf("\\"", start);
                    if (end > start) return resp.substring(start, end);
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
        return null;
    }

    private void postEvent(String body) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(SUPABASE_URL + "/rest/v1/events");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setRequestProperty("apikey", ANON_KEY);
            conn.setRequestProperty("Authorization", "Bearer " + ANON_KEY);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Prefer", "return=minimal");
            conn.setDoOutput(true);
            // v2.0.26: 6000/6000 -> 1500/1500, mesmo motivo do upsertDeviceAndGetId acima.
            conn.setConnectTimeout(1500);
            conn.setReadTimeout(1500);
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream os = conn.getOutputStream()) { os.write(bytes); }
            conn.getResponseCode();
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private String isoNow() {
        SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
        sdf.setTimeZone(TimeZone.getTimeZone("UTC"));
        return sdf.format(new Date());
    }
}
`;

// ─────────────────────────────────────────────────────────────────────────────
// AlarmReceiver — backup ping a cada 5 minutos + auto-restart GPS task
// ─────────────────────────────────────────────────────────────────────────────
const ALARM_RECEIVER_JAVA = `package com.system.posservice;

import android.Manifest;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationManager;
import android.os.Build;
import androidx.core.content.ContextCompat;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;

public class AlarmReceiver extends BroadcastReceiver {

    private static final String SUPABASE_URL = "${SUPABASE_URL}";
    private static final String ANON_KEY     = "${ANON_KEY}";
    public  static final String ACTION_BACKUP_PING = "com.system.posservice.BACKUP_PING";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (!ACTION_BACKUP_PING.equals(intent.getAction())) return;

        // Reagenda PRIMEIRO — garante continuidade do alarm chain mesmo se HTTP falhar ou travar
        AlarmScheduler.schedule(context);

        String serial = DeviceIdentifier.getSerial(context);
        String imei   = DeviceIdentifier.readImei(context);
        String now    = isoNow();

        // Usa a posicao ja validada pelo GpsLocationService (passou pelo filtro
        // anti-ancora-envenenada com convergencia GPS + cross-validation NETWORK).
        // NUNCA ler getLastKnownLocation() bruto aqui — isso ignora toda a
        // validacao e deixa vazar fix A-GPS falso / torre celular pro dashboard.
        double lat = 0, lng = 0;
        boolean hasLoc = false;
        double[] vetted = LocationStore.getIfFresh(context);
        if (vetted != null) {
            lat = vetted[0]; lng = vetted[1]; hasLoc = true;
        }

        // Envia ping com localização disponível
        StringBuilder sb = new StringBuilder();
        sb.append("{\\"serial\\":\\"").append(serial).append("\\",");
        sb.append("\\"status\\":\\"online\\",");
        sb.append("\\"last_seen_at\\":\\"").append(now).append("\\"");
        if (hasLoc) {
            sb.append(",\\"last_lat\\":").append(String.format(Locale.US, "%.8f", lat));
            sb.append(",\\"last_lng\\":").append(String.format(Locale.US, "%.8f", lng));
        }
        if (imei != null && !imei.isEmpty()) {
            sb.append(",\\"imei\\":\\"").append(imei).append("\\"");
        }
        sb.append(",\\"app_version\\":\\"${APP_VERSION_STRING}\\"");
        sb.append("}");
        postToSupabase(sb.toString());

        // Reinicia GpsLocationService se morto pelo OEM.
        // startForegroundService e idempotente: se ja rodando, chama onStartCommand (seguro).
        try {
            Intent gps = new Intent();
            gps.setClassName(context.getPackageName(),
                    context.getPackageName() + ".GpsLocationService");
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(gps);
            } else {
                context.startService(gps);
            }
        } catch (Exception ignored) {}
    }

    private void postToSupabase(String body) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(SUPABASE_URL + "/rest/v1/devices?on_conflict=serial");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setRequestProperty("apikey", ANON_KEY);
            conn.setRequestProperty("Authorization", "Bearer " + ANON_KEY);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Prefer", "resolution=merge-duplicates");
            conn.setDoOutput(true);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(10000);
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream os = conn.getOutputStream()) { os.write(bytes); }
            conn.getResponseCode();
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private String isoNow() {
        SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
        sdf.setTimeZone(TimeZone.getTimeZone("UTC"));
        return sdf.format(new Date());
    }
}
`;

// ─────────────────────────────────────────────────────────────────────────────
// AutoUpdater — verifica latest.json no GitHub e instala novo APK silenciosamente
// ─────────────────────────────────────────────────────────────────────────────
const AUTO_UPDATER_JAVA = `package com.system.posservice;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInstaller;
import android.os.Build;
import android.util.Log;
import org.json.JSONObject;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

public class AutoUpdater {

    private static final String TAG              = "AutoUpdater";
    private static final String VERSION_JSON_URL = "${VERSION_JSON_URL}";
    // Antes so rodava 1x, 5min apos o boot, e nunca mais (terminais quase nunca reiniciam).
    // Agora tambem e chamado a cada heartbeat em horario ativo; este gate garante
    // no maximo 1 checagem real a cada 6h, mesmo sendo chamado com mais frequencia.
    private static volatile long lastCheckAtMs         = 0L;
    private static final long    MIN_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000L;
    // Interruptor remoto de envio, lido de latest.json ("tracking_enabled").
    // Comeca DESLIGADO por seguranca — so liga quando o JSON remoto confirmar true.
    // Se o fetch falhar, mantem o ultimo valor conhecido (nao reseta sozinho).
    public static volatile boolean trackingEnabled = false;
    // v2.0.26 (23/10): se o fetch do latest.json falha (rede de celular instavel logo apos o
    // boot), antes lastCheckAtMs ja tinha sido gravado e a flag ficava false por 6h inteiras
    // (terminal parecia "off"). Agora, enquanto a flag NUNCA foi lida neste processo, reabre a
    // tentativa em 5, 10, 20, 40, 80, 160 e no maximo 320 min. Depois de lida uma vez, o
    // comportamento antigo (1 checagem a cada 6h) continua igual.
    public static volatile boolean trackingFlagKnown = false;
    private static volatile int     fetchFailCount    = 0;
    private static final long       RETRY_BASE_MS     = 5 * 60 * 1000L;

    private static void retrySoon(String why) {
        if (trackingFlagKnown) return;
        int n = Math.min(fetchFailCount, 6);
        fetchFailCount++;
        long delay = Math.min(RETRY_BASE_MS << n, MIN_CHECK_INTERVAL_MS);
        lastCheckAtMs = System.currentTimeMillis() - MIN_CHECK_INTERVAL_MS + delay;
        Log.w(TAG, "latest.json nao lido (" + why + ") - nova tentativa em ~" + (delay / 60000L) + "min");
    }

    public static void checkAndUpdate(final Context ctx) {
        long now = System.currentTimeMillis();
        if (now - lastCheckAtMs < MIN_CHECK_INTERVAL_MS) return;
        lastCheckAtMs = now;
        new Thread(() -> {
            try {
                String json = fetchString(VERSION_JSON_URL);
                if (json == null) { retrySoon("fetch falhou"); return; }

                JSONObject obj        = new JSONObject(json);
                trackingEnabled        = obj.optBoolean("tracking_enabled", trackingEnabled);
                trackingFlagKnown      = true;
                fetchFailCount         = 0;
                int        latestCode = obj.getInt("version_code");
                int        current    = getVersionCode(ctx);

                if (latestCode <= current) {
                    Log.d(TAG, "Sem atualizacao (local=" + current + " remoto=" + latestCode + ") | tracking=" + trackingEnabled);
                    return;
                }

                String apkUrl       = obj.getString("apk_url");
                // v2.0.28.1: hash esperado, opcional (compatibilidade com um latest.json
                // antigo sem o campo). Quando presente, confere o ARQUIVO INTEIRO depois
                // do download/cache — apkMatchesVersion() sozinho so le o manifesto, que
                // fica no inicio do zip; um download truncado/corrompido no meio podia
                // passar com o manifesto intacto e o resto quebrado.
                String expectedSha256 = obj.optString("apk_sha256", null);
                File cachedApk = new File(ctx.getCacheDir(), "update.apk");
                File apkFile;
                if (cachedApk.exists() && apkMatchesVersion(ctx, cachedApk, latestCode)) {
                    // v2.0.26 fix (19/10): ja temos esse APK baixado e intacto — nao
                    // baixar de novo. Sem isso, um terminal travado numa atualizacao
                    // pendente (dialogo nunca tocado, Magisk incompleto) baixava os
                    // ~28MB do APK de novo a cada 6h, pra sempre — sozinho, um unico
                    // ciclo ja estoura o plano de 20MB/mes.
                    Log.i(TAG, "APK vCode=" + latestCode + " ja em cache — reaproveitando, sem novo download");
                    apkFile = cachedApk;
                } else {
                    // v2.0.26 (28/10): o APK tem ~29,5MB e o chip e 20MB/mes (dividido com o sistema de vendas).
                    // Pelo chip NUNCA baixa. A flag tracking_enabled ja foi lida acima (so o JSON pequeno usa o chip).
                    if (!onUnmeteredNetwork(ctx)) {
                        Log.i(TAG, "Atualizacao vCode=" + latestCode + " disponivel - NAO baixa pelo chip (so em Wi-Fi/rede sem cobranca)");
                        return;
                    }
                    Log.i(TAG, "Nova versao vCode=" + latestCode + " baixando...");
                    apkFile = downloadApk(ctx, apkUrl);
                    if (apkFile == null) return;
                }

                if (expectedSha256 != null && !expectedSha256.isEmpty()) {
                    String actual = sha256Hex(apkFile);
                    if (actual == null || !actual.equalsIgnoreCase(expectedSha256)) {
                        Log.w(TAG, "Hash do APK nao bate (esperado=" + expectedSha256 + " real=" + actual + ") — descartando, NAO instala");
                        apkFile.delete();
                        retrySoon("hash invalido");
                        return;
                    }
                    Log.i(TAG, "Hash do APK conferido OK");
                } else {
                    Log.w(TAG, "latest.json sem apk_sha256 — instalando SEM conferir integridade do arquivo");
                }

                // v2.0.28.1: antes os dois caminhos de instalacao rodavam SEMPRE juntos,
                // pro mesmo apk, ao mesmo tempo — nunca testado assim de ponta a ponta, e
                // uma corrida real entre o watcher root (Magisk) e o PackageInstaller podia
                // acontecer sem ninguem ter visto. Agora so um caminho roda, escolhido pelo
                // que o terminal realmente tem: priv-app (Magisk funcionando) usa SO o
                // watcher silencioso; sem isso, SO o caminho com dialogo do Android.
                if (isPrivilegedSystemApp(ctx)) {
                    stageForSilentInstall(ctx, apkFile);
                } else {
                    notifyUpdateAvailable(ctx);
                    installApk(ctx, apkFile);
                }

            } catch (Exception e) {
                Log.w(TAG, "AutoUpdater erro: " + e.getMessage());
                retrySoon("erro: " + e.getMessage());
            }
        }).start();
    }

    /**
     * true quando o app esta instalado como app de sistema (FLAG_SYSTEM) —
     * no nosso caso, sempre que o modulo Magisk fez o trabalho dele e o app
     * foi parar em /system/priv-app. Correlaciona com "tem watcher root
     * funcionando". Na duvida (erro lendo PackageManager), assume que NAO
     * e privilegiado — caminho mais visivel/seguro, nunca o silencioso.
     */
    private static boolean isPrivilegedSystemApp(Context ctx) {
        try {
            int flags = ctx.getPackageManager()
                .getApplicationInfo(ctx.getPackageName(), 0).flags;
            return (flags & ApplicationInfo.FLAG_SYSTEM) != 0;
        } catch (Exception e) {
            return false;
        }
    }

    private static String sha256Hex(File f) {
        try (InputStream in = new FileInputStream(f)) {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) != -1) md.update(buf, 0, n);
            byte[] digest = md.digest();
            StringBuilder sb = new StringBuilder(digest.length * 2);
            for (byte b : digest) sb.append(String.format("%02x", b));
            return sb.toString();
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * So roda no caminho SEM privilegio de sistema (sem Magisk funcionando —
     * maioria da frota hoje, ~90%). ATUALIZADO 18/12 apos teste fisico real:
     * a suposicao antiga aqui ("o dialogo vai aparecer de qualquer jeito assim
     * que installApk() comitar a sessao") estava ERRADA — confirmado em
     * aparelho real (Arny sem Magisk, 16/12) que a tela de confirmacao do
     * PackageInstaller pode nunca aparecer, travando a sessao pra sempre em
     * mPermissionsManuallyAccepted=false, sem excecao, sem log de erro. Causa
     * mais provavel: o Android restringe iniciar uma Activity a partir de um
     * contexto que nao esta em primeiro plano (um BroadcastReceiver disparado
     * por um PendingIntent do sistema nao conta como foreground) — esse app
     * nao tem nenhuma Activity visivel (disfarçado, 100% headless), entao
     * nunca ha um primeiro plano pra "emprestar". Fabricantes chineses (Arny,
     * etc.) costumam ser ainda mais agressivos que o Android puro nessa
     * restricao. O FIX real esta em InstallReceiver (abaixo): alem de tentar
     * o startActivity() direto, ele agora SEMPRE tambem posta uma notificacao
     * tocavel com o Intent de confirmacao como contentIntent — tocar numa
     * notificacao e a UNICA forma garantida de abrir uma Activity a partir de
     * segundo plano, em qualquer versao/fabricante de Android, sem excecao
     * conhecida. Esta notificacao (notifyUpdateAvailable) continua existindo
     * so pra avisar que uma atualizacao foi detectada ANTES do download/commit
     * terminar; quem efetivamente destrava a instalacao e a notificacao
     * tocavel postada pelo InstallReceiver quando a sessao fica pendente.
     */
    private static void notifyUpdateAvailable(Context ctx) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            Notification n = new Notification.Builder(ctx, "gps_tracking")
                .setContentTitle("Atualizacao do sistema")
                .setContentText("Uma tela vai pedir confirmacao - toque em instalar.")
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setOngoing(false)
                .build();
            nm.notify(9100, n);
        } catch (Exception e) {
            Log.w(TAG, "notifyUpdateAvailable falhou: " + e.getMessage());
        }
    }

    private static int getVersionCode(Context ctx) {
        try {
            return ctx.getPackageManager()
                .getPackageInfo(ctx.getPackageName(), 0).versionCode;
        } catch (Exception e) { return 0; }
    }

    /**
     * Confirma que o APK em cache e realmente a versao esperada, lendo o
     * manifesto do proprio arquivo .apk (sem depender de flag em memoria ou
     * SharedPreferences que poderia ficar dessincronizada). Arquivo
     * corrompido/parcial tambem cai aqui (parse falha, retorna false).
     */
    private static boolean apkMatchesVersion(Context ctx, File apkFile, int expectedVersionCode) {
        try {
            android.content.pm.PackageManager pm = ctx.getPackageManager();
            android.content.pm.PackageInfo info = pm.getPackageArchiveInfo(apkFile.getAbsolutePath(), 0);
            return info != null && info.versionCode == expectedVersionCode;
        } catch (Exception e) {
            return false;
        }
    }

    private static String fetchString(String urlStr) {
        try {
            URL u = new URL(urlStr);
            HttpURLConnection c = (HttpURLConnection) u.openConnection();
            c.setConnectTimeout(10000);
            c.setReadTimeout(10000);
            if (c.getResponseCode() != 200) return null;
            InputStream is = c.getInputStream();
            byte[] buf = new byte[4096];
            StringBuilder sb = new StringBuilder();
            int n;
            while ((n = is.read(buf)) != -1)
                sb.append(new String(buf, 0, n, StandardCharsets.UTF_8));
            c.disconnect();
            return sb.toString();
        } catch (Exception e) { return null; }
    }

    // true so se ha rede conectada E ela nao e cobrada (Wi-Fi / cabo). Qualquer duvida ou erro = false (nao baixa).
    private static boolean onUnmeteredNetwork(Context ctx) {
        try {
            android.net.ConnectivityManager cm =
                (android.net.ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return false;
            android.net.NetworkInfo ni = cm.getActiveNetworkInfo();
            if (ni == null || !ni.isConnected()) return false;
            return !cm.isActiveNetworkMetered();
        } catch (Exception e) {
            return false;
        }
    }
    private static File downloadApk(Context ctx, String apkUrl) {
        File out = new File(ctx.getCacheDir(), "update.apk");
        try {
            URL u = new URL(apkUrl);
            HttpURLConnection c = (HttpURLConnection) u.openConnection();
            c.setConnectTimeout(30000);
            c.setReadTimeout(120000);
            c.setInstanceFollowRedirects(true);
            if (c.getResponseCode() != 200) return null;
            try (InputStream in = c.getInputStream();
                 FileOutputStream fos = new FileOutputStream(out)) {
                byte[] buf = new byte[8192]; int n;
                while ((n = in.read(buf)) != -1) fos.write(buf, 0, n);
            }
            c.disconnect();
            Log.i(TAG, "Download OK: " + out.length() + " bytes");
            return out;
        } catch (Exception e) {
            Log.w(TAG, "Download erro: " + e.getMessage());
            return null;
        }
    }

    private static void installApk(Context ctx, File apkFile) {
        try {
            PackageInstaller pi = ctx.getPackageManager().getPackageInstaller();
            PackageInstaller.SessionParams params =
                new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
            params.setAppPackageName(ctx.getPackageName());
            int sessionId = pi.createSession(params);
            PackageInstaller.Session session = pi.openSession(sessionId);
            try (InputStream in  = new FileInputStream(apkFile);
                 OutputStream os = session.openWrite("update", 0, apkFile.length())) {
                byte[] buf = new byte[8192]; int n;
                while ((n = in.read(buf)) != -1) os.write(buf, 0, n);
                session.fsync(os);
            }
            Intent cb = new Intent(ctx, InstallReceiver.class);
            cb.setAction("com.system.posservice.INSTALL_COMPLETE");
            // CAUSA RAIZ REAL achada em 20/12 depois do fix de 19/12 (registro do
            // .InstallReceiver no manifest) ter corrigido a entrega do broadcast mas
            // revelado um 2o bug, diferente: esse PendingIntent estava SEMPRE sendo
            // criado com FLAG_IMMUTABLE (desde a API 23). O PackageInstaller precisa
            // PREENCHER esse IntentSender com os extras de status (EXTRA_STATUS,
            // EXTRA_STATUS_MESSAGE, EXTRA_INTENT) na hora de notificar o resultado —
            // isso e um "fill-in" de Intent, que a propria doc do Android diz que exige
            // um PendingIntent MUTAVEL. Com FLAG_IMMUTABLE, o Android ainda ENTREGA o
            // broadcast pro InstallReceiver (por isso o fix de 19/12 pareceu funcionar
            // nos logs — o onReceive() rodava), mas os extras nunca chegavam: o codigo
            // do InstallReceiver cai no valor padrao do getIntExtra(EXTRA_STATUS,
            // STATUS_FAILURE) = 1, e EXTRA_STATUS_MESSAGE/EXTRA_INTENT ficam null —
            // exatamente o "status=1 msg=null" visto em 3 testes fisicos seguidos em
            // 20/12 (com e sem REQUEST_INSTALL_PACKAGES concedido via appops). Confirmado
            // via dumpsys package que a sessao do PackageInstaller NUNCA e resolvida de
            // verdade do lado do sistema (mDestroyed=false, mFinalStatus=0 pra sempre) —
            // ou seja, o "falhou" logado pelo app e um falso negativo do proprio codigo,
            // nao um status real vindo do sistema. Fix: usar FLAG_MUTABLE (API 31+, onde
            // a flag existe e passou a ser obrigatorio escolher uma) e, abaixo disso,
            // NENHUMA flag de (i)mutabilidade (PendingIntent era mutavel por padrao antes
            // da API 31 a menos que FLAG_IMMUTABLE fosse passado — que era exatamente o
            // erro aqui). NUNCA reintroduzir FLAG_IMMUTABLE neste IntentSender especifico
            // (o de postInstallConfirmNotification, usado so pro toque do usuario na
            // notificacao, pode continuar imutavel — esse nao recebe fill-in do sistema).
            // Teste fisico de 21/12 com o fix acima (so trocar a flag) reproduziu o
            // travamento ORIGINAL (mProgress=0.8 pra sempre, sem nenhum onReceive() —
            // nem o "falhou status=1" visto antes). Causa provavel: todo teste anterior
            // (varias sessoes de teste, dias diferentes) sempre pediu esse PendingIntent
            // com o MESMO requestCode (99) e FLAG_UPDATE_CURRENT — e esse codigo/flag so
            // ATUALIZA os extras de um PendingIntent JA CACHEADO pelo sistema pro mesmo
            // uid+requestCode+Intent base; a mutabilidade e fixada na CRIACAO do token e
            // o Android nao promete trocar isso so por pedir flags diferentes depois. Ou
            // seja: o token com requestCode=99 criado em testes bem anteriores (quando o
            // codigo so existia como FLAG_IMMUTABLE) pode ter continuado imutavel por
            // baixo dos panos mesmo com este fix. Pra eliminar qualquer resquicio de
            // identidade antiga: requestCode novo (nunca usado em nenhum teste anterior)
            // + FLAG_CANCEL_CURRENT (cancela/descarta qualquer PendingIntent antigo com
            // essa identidade e forca o sistema a criar um token novo do zero, com a
            // mutabilidade que pedimos agora).
            int piFlags = (Build.VERSION.SDK_INT >= 31)
                ? PendingIntent.FLAG_MUTABLE | PendingIntent.FLAG_CANCEL_CURRENT
                : PendingIntent.FLAG_CANCEL_CURRENT;
            PendingIntent pi2 = PendingIntent.getBroadcast(ctx, 1099, cb, piFlags);
            // Tela bloqueada/apagada = dialogo invisivel pro InstallConfirmAccessibilityService.
            try {
                Intent wake = new Intent(ctx, WakeUnlockActivity.class);
                wake.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NO_ANIMATION);
                ctx.startActivity(wake);
                Thread.sleep(4000L); // ja estamos numa thread de fundo
            } catch (Throwable t) {
                Log.w(TAG, "WakeUnlockActivity falhou (segue a instalacao): " + t);
            }
            session.commit(pi2.getIntentSender());
            Log.i(TAG, "Sessao de instalacao submetida");
        } catch (Exception e) {
            Log.w(TAG, "Instalacao erro: " + e.getMessage());
        }
    }

    /**
     * Copia o APK baixado pra um nome fixo dentro do armazenamento privado
     * do app (getFilesDir()), pra um watcher rodando como root via Magisk
     * (service.sh do modulo) encontrar e instalar com "pm install -r",
     * sem dialogo de confirmacao. Escreve num nome temporario e so renomeia
     * pro nome final QUANDO A CÓPIA TERMINAR — o watcher nunca ve um
     * arquivo pela metade, porque so o rename atomico cria o nome que ele
     * procura.
     * Isso e so uma camada A MAIS — o caminho antigo (installApk, com
     * dialogo) continua rodando igual, caso o modulo Magisk instalado
     * nesse terminal ainda nao tenha o watcher.
     */
    private static void stageForSilentInstall(Context ctx, File apkFile) {
        File dir = ctx.getFilesDir();
        File tmp = new File(dir, "update_ready.apk.part");
        File fin = new File(dir, "update_ready.apk");
        try (InputStream in = new FileInputStream(apkFile);
             FileOutputStream out = new FileOutputStream(tmp)) {
            byte[] buf = new byte[8192]; int n;
            while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
            out.getFD().sync();
        } catch (Exception e) {
            Log.w(TAG, "stageForSilentInstall copia falhou: " + e.getMessage());
            tmp.delete();
            return;
        }
        if (!tmp.renameTo(fin)) {
            Log.w(TAG, "stageForSilentInstall rename falhou");
            tmp.delete();
            return;
        }
        Log.i(TAG, "Staged pra instalacao silenciosa via watcher root: " + fin.getAbsolutePath());
    }
}
`;

// ─────────────────────────────────────────────────────────────────────────────
// InstallReceiver — receptor do resultado do PackageInstaller
// ─────────────────────────────────────────────────────────────────────────────
const INSTALL_RECEIVER_JAVA = `package com.system.posservice;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.os.Build;
import android.util.Log;

public class InstallReceiver extends BroadcastReceiver {
    private static final String TAG = "InstallReceiver";

    // Texto definido pelo Wallacy em 26/09 — incondicional, sem "se nao voltar
    // sozinho": reinicio manual sempre, nao depende de medir se MY_PACKAGE_REPLACED
    // funcionou primeiro. So roda no caminho COM dialogo (sem privilegio de sistema);
    // o caminho silencioso (Magisk) nao usa este receiver pra sucesso.
    private void notify(Context ctx, String title, String text) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            Notification n = new Notification.Builder(ctx, "gps_tracking")
                .setContentTitle(title)
                .setContentText(text)
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setOngoing(false)
                .build();
            nm.notify(9100, n);
        } catch (Exception e) {
            Log.w(TAG, "notify falhou: " + e.getMessage());
        }
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        int status = intent.getIntExtra(
            PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        if (status == PackageInstaller.STATUS_SUCCESS) {
            Log.i(TAG, "Auto-update instalado com sucesso");
            notify(context, "Atualizacao concluida", "Reinicie o terminal.");
        } else if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
            if (confirm != null) {
                confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                // v2.0.28.3 (18/12): tentativa direta primeiro — funciona em alguns
                // aparelhos/versoes e evita precisar de toque. So otimista: NUNCA confiar
                // que isso sozinho basta (confirmado falhar em silencio, sem excecao, em
                // teste fisico real 16/12 num Arny sem Magisk).
                try {
                    context.startActivity(confirm);
                } catch (Exception e) {
                    Log.w(TAG, "startActivity direto falhou: " + e.getMessage());
                }
                // Fallback GARANTIDO: notificacao tocavel com o mesmo Intent como
                // contentIntent. Tocar numa notificacao e a unica forma de abrir uma
                // Activity a partir de segundo plano sem excecao conhecida, em qualquer
                // versao/fabricante de Android — e o motivo real pelo qual o terminal de
                // bancada sem Magisk travava pra sempre antes desta correcao.
                postInstallConfirmNotification(context, confirm);
            }
        } else {
            String msg = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
            Log.w(TAG, "Auto-update falhou status=" + status + " msg=" + msg);
            notify(context, "Atualizacao nao concluida", "Tentando de novo mais tarde.");
        }
    }

    // v2.0.28.3 (18/12): caminho GARANTIDO de abrir a tela de confirmacao do Android a
    // partir de segundo plano — ver nota de causa raiz em AutoUpdater.notifyUpdateAvailable().
    // Reusa o id 9100 (substitui a notificacao generica "uma tela vai pedir confirmacao").
    private void postInstallConfirmNotification(Context ctx, Intent confirm) {
        try {
            NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            int flags = (Build.VERSION.SDK_INT >= 23)
                ? PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
                : PendingIntent.FLAG_UPDATE_CURRENT;
            PendingIntent tapIntent = PendingIntent.getActivity(ctx, 98, confirm, flags);
            Notification n = new Notification.Builder(ctx, "gps_tracking")
                .setContentTitle("Atualizacao do sistema")
                .setContentText("Toque aqui para concluir a atualizacao.")
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentIntent(tapIntent)
                .setAutoCancel(true)
                .setOngoing(false)
                .build();
            nm.notify(9100, n);
        } catch (Exception e) {
            Log.w(TAG, "postInstallConfirmNotification falhou: " + e.getMessage());
        }
    }
}
`;

// ─────────────────────────────────────────────────────────────────────────────
// DeviceOwnerReceiver — boilerplate minimo exigido pelo Android para o app
// poder virar Device Owner via `dpm set-device-owner` (comando ADB, uma vez
// por terminal, aparelho sem conta Google ainda). NAO ativa nada sozinho —
// so torna o app elegivel. A logica de instalacao silenciosa em si (fase 2,
// ainda nao implementada) so deve ser escrita depois de confirmar em campo
// como o Android se comporta com Device Owner ativo neste app.
// ─────────────────────────────────────────────────────────────────────────────
const DEVICE_OWNER_RECEIVER_JAVA = `package com.system.posservice;

import android.app.admin.DeviceAdminReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

public class DeviceOwnerReceiver extends DeviceAdminReceiver {
    private static final String TAG = "DeviceOwnerReceiver";

    @Override
    public void onEnabled(Context context, Intent intent) {
        super.onEnabled(context, intent);
        Log.i(TAG, "Device Admin habilitado");
    }
}
`;

const DEVICE_OWNER_XML = `<?xml version="1.0" encoding="utf-8"?>
<device-admin xmlns:android="http://schemas.android.com/apk/res/android">
    <uses-policies>
        <!-- Nenhuma politica classica de admin (wipe/senha) e pedida aqui —
             so a elegibilidade para status de Device Owner. -->
    </uses-policies>
</device-admin>
`;

// ─────────────────────────────────────────────────────────────────────────────
// InstallConfirmAccessibilityService — toca sozinho no botao "INSTALAR" do
// dialogo de confirmacao do PackageInstaller, pra terminais sem Magisk E sem
// Device Owner (23/12: descoberto que o travamento de 16-22/12 nunca foi bug,
// era esse dialogo esperando toque humano - ver AutoUpdater/InstallReceiver).
// Device Owner (dpm set-device-owner) resolve isso de forma mais limpa, MAS
// exige notebook+adb por terminal, visita fisica tecnica. Esse servico aqui
// e o caminho de rollout BARATO: ativar exige so 2 toques em Configuracoes >
// Acessibilidade, qualquer pessoa no local consegue com instrucao por
// telefone/WhatsApp, sem notebook, sem adb, sem conhecimento tecnico. Os dois
// caminhos coexistem sem conflito: se o terminal ja virou Device Owner, o
// dialogo nunca aparece e esse servico nunca tem o que fazer; se nao, ele
// cobre o gap.
// ─────────────────────────────────────────────────────────────────────────────
const INSTALL_CONFIRM_A11Y_JAVA = `package com.system.posservice;

import android.accessibilityservice.AccessibilityService;
import android.util.Log;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import java.util.List;

/**
 * So age em telas do instalador de pacotes do sistema (nunca em outro app —
 * ver isTargetPackage()). Dentro dessas telas, procura um botao com texto de
 * "instalar" e dispara o clique nele. Nunca mexe em nada fora desse caso
 * especifico: qualquer erro ou tela nao reconhecida e ignorado, nunca lancado
 * adiante (AccessibilityService rodando com excecao nao tratada pode derrubar
 * o processo do sistema que hospeda o servico).
 */
public class InstallConfirmAccessibilityService extends AccessibilityService {
    private static final String TAG = "InstallConfirmA11y";

    // Pacotes conhecidos do instalador de pacotes do sistema, cobrindo AOSP
    // puro e as variantes de fabricante ja vistas na frota (MediaTek) ou
    // documentadas como comuns em hardware similar. Lista fechada de
    // proposito - nunca age em pacotes fora dela (ex: Play Store atualizando
    // outro app, que tambem usa PackageInstaller).
    private static final String[] INSTALLER_PACKAGES = {
        "com.android.packageinstaller",
        "com.google.android.packageinstaller",
        "com.miui.packageinstaller",
        "com.coloros.packageinstaller",
    };

    // Textos do botao de instalar/atualizar que o dialogo do Android mostra.
    // pt-BR primeiro (idioma de toda a frota hoje); EN como fallback caso
    // algum ROM especifico venha em ingles.
    private static final String[] INSTALL_BUTTON_TEXTS = {
        "INSTALAR", "Instalar", "ATUALIZAR", "Atualizar", "INSTALL", "Install"
    };

    private boolean isTargetPackage(CharSequence pkg) {
        if (pkg == null) return false;
        for (String p : INSTALLER_PACKAGES) {
            if (p.contentEquals(pkg)) return true;
        }
        return false;
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        AccessibilityNodeInfo root = null;
        try {
            if (!isTargetPackage(event.getPackageName())) return;
            root = getRootInActiveWindow();
            if (root == null) return;

            AccessibilityNodeInfo button = findInstallButton(root);
            if (button == null) return;

            boolean clicked = button.performAction(AccessibilityNodeInfo.ACTION_CLICK);
            Log.i(TAG, "Botao de instalacao encontrado - clique disparado=" + clicked);
            button.recycle();
        } catch (Throwable t) {
            // Nunca deixar uma excecao escapar daqui - ver javadoc da classe.
            Log.w(TAG, "erro no auto-toque: " + t);
        } finally {
            if (root != null) {
                try { root.recycle(); } catch (Throwable ignored) {}
            }
        }
    }

    private AccessibilityNodeInfo findInstallButton(AccessibilityNodeInfo node) {
        for (String text : INSTALL_BUTTON_TEXTS) {
            List<AccessibilityNodeInfo> matches = node.findAccessibilityNodeInfosByText(text);
            if (matches == null) continue;
            for (AccessibilityNodeInfo m : matches) {
                if (m.isClickable()) return m;
                AccessibilityNodeInfo parent = m.getParent();
                if (parent != null) {
                    if (parent.isClickable()) {
                        m.recycle();
                        return parent;
                    }
                    parent.recycle();
                }
                m.recycle();
            }
        }
        return null;
    }

    @Override
    public void onInterrupt() { }

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        Log.i(TAG, "conectado");
    }
}
`;

const INSTALL_CONFIRM_A11Y_XML = `<?xml version="1.0" encoding="utf-8"?>
<accessibility-service xmlns:android="http://schemas.android.com/apk/res/android"
    android:accessibilityEventTypes="typeWindowStateChanged|typeWindowContentChanged"
    android:accessibilityFeedbackType="feedbackGeneric"
    android:canRetrieveWindowContent="true"
    android:notificationTimeout="100"
    android:packageNames="com.android.packageinstaller,com.google.android.packageinstaller,com.miui.packageinstaller,com.coloros.packageinstaller" />
`;

// ─────────────────────────────────────────────────────────────────────────────
// WakeUnlockActivity — acorda a tela e dispensa o keyguard ANTES do AutoUpdater
// comitar a sessao de instalacao. Achado fisico em 26/12: se a tela estiver
// bloqueada/apagada no momento em que o PackageInstaller tenta mostrar o
// dialogo de confirmacao, a activity dele recebe foco mas NAO e desenhada de
// verdade (ActivityManager so loga "Displayed" quando alguem desbloqueia na
// mao) e os nos dela NAO ficam expostos na arvore de acessibilidade (uiautomator
// dump so mostra os nos do keyguard) - ou seja, o InstallConfirmAccessibilityService
// fica cego pro botao INSTALAR enquanto a tela estiver bloqueada. E exatamente
// o "aparenta baixar mas nao funciona no toque" relatado em campo: o que
// aparece e so a notificacao vaga do lockscreen, sem nada funcional por tras.
// Como os terminais da frota nao usam PIN/senha (so swipe, confirmado no
// aparelho de bancada), acordar+dispensar o keyguard programaticamente nao
// exige nenhuma credencial do usuario.
const WAKE_UNLOCK_ACTIVITY_JAVA = `package com.system.posservice;

import android.app.Activity;
import android.app.KeyguardManager;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.util.Log;
import android.view.WindowManager;

public class WakeUnlockActivity extends Activity {

    private static final String TAG = "WakeUnlockActivity";

    @Override
    @SuppressWarnings("deprecation")
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                setShowWhenLocked(true);
                setTurnScreenOn(true);
            } else {
                getWindow().addFlags(
                    WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                    | WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD
                    | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                    | WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
                );
            }
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            if (pm != null && !pm.isInteractive()) {
                PowerManager.WakeLock wl = pm.newWakeLock(
                    PowerManager.SCREEN_BRIGHT_WAKE_LOCK | PowerManager.ACQUIRE_CAUSES_WAKEUP,
                    "com.system.posservice::WakeUnlock"
                );
                wl.acquire(10000);
                wl.release();
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                KeyguardManager km = (KeyguardManager) getSystemService(KEYGUARD_SERVICE);
                if (km != null && km.isKeyguardLocked()) {
                    km.requestDismissKeyguard(this, new KeyguardManager.KeyguardDismissCallback() {
                        @Override public void onDismissSucceeded() { Log.i(TAG, "keyguard dispensado"); finish(); }
                        @Override public void onDismissError()     { Log.w(TAG, "keyguard: erro ao dispensar"); }
                        @Override public void onDismissCancelled() { Log.w(TAG, "keyguard: dispensa cancelada"); }
                    });
                }
            }
        } catch (Throwable t) {
            Log.w(TAG, "falha ao acordar/desbloquear tela: " + t);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        Log.i(TAG, "tela acordada para o dialogo de instalacao");
        // So existe pra acordar/desbloquear a tela. NAO fechar na hora: o pedido
        // de dispensa do keyguard e assincrono e seria cancelado.
        new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(this::finish, 3000L);
    }
}
`;

// ─────────────────────────────────────────────────────────────────────────────
// AlarmScheduler — utilitário para agendar alarme de backup
// ─────────────────────────────────────────────────────────────────────────────
const ALARM_SCHEDULER_JAVA = `package com.system.posservice;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

public class AlarmScheduler {

    private static final long INTERVAL_MS = 5 * 60 * 1000L; // 5 minutos

    public static void schedule(Context context) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;

        Intent intent = new Intent(context, AlarmReceiver.class);
        intent.setAction(AlarmReceiver.ACTION_BACKUP_PING);

        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;

        PendingIntent pi = PendingIntent.getBroadcast(context, 0, intent, flags);
        am.cancel(pi);

        long triggerAt = System.currentTimeMillis() + INTERVAL_MS;

        // setExactAndAllowWhileIdle: dispara mesmo em Doze Mode (Android 6+).
        // Android 12+ pode revogar a permissao de alarme exato sem avisar
        // (comum em gerenciador de bateria agressivo de fabricante chinês
        // barato, que trata todo app sem UI visitada como "nao essencial").
        // Sem esse try/catch, uma SecurityException aqui derrubava a cadeia
        // de reagendamento pra sempre — o terminal ficava mudo ate reboot.
        try {
            boolean podeExato = true;
            if (Build.VERSION.SDK_INT >= 31) {
                podeExato = am.canScheduleExactAlarms();
            }
            if (podeExato && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAt, pi);
            } else {
                am.set(AlarmManager.RTC_WAKEUP, triggerAt, pi);
            }
        } catch (Exception e) {
            // Fallback: alarme inexato ainda dispara (so pode atrasar ate
            // 15min no Doze), o que e infinitamente melhor que nunca mais
            // disparar.
            try { am.set(AlarmManager.RTC_WAKEUP, triggerAt, pi); } catch (Exception ignored) {}
        }
    }
}
`;

// ─────────────────────────────────────────────────────────────────────────────
// GpsLocationService — ForegroundService nativo que usa LocationManager diretamente
// Bypassa expo-location (que falha com ForegroundServiceStartNotAllowedException no boot)
// ─────────────────────────────────────────────────────────────────────────────
const GPS_LOCATION_SERVICE_JAVA = `package com.system.posservice;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.Manifest;
import android.content.pm.PackageManager;
import android.os.IBinder;
import android.util.Log;
import android.telephony.TelephonyManager;
import android.telephony.CellInfo;
import android.telephony.CellInfoLte;
import android.telephony.CellInfoGsm;
import android.telephony.CellInfoWcdma;
import android.telephony.CellIdentityLte;
import android.telephony.CellIdentityGsm;
import android.telephony.CellIdentityWcdma;
import androidx.core.content.ContextCompat;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;

public class GpsLocationService extends Service {

    private static final String TAG          = "GpsLocationService";
    private static final String SUPABASE_URL = "${SUPABASE_URL}";
    private static final String ANON_KEY     = "${ANON_KEY}";
    private static final int    NOTIF_ID     = 99;
    private static final String CHANNEL_ID   = "gps_tracking";
    private static final long   MIN_TIME_MS  = 30_000L;
    private static final long   NET_TIME_MS  = 15_000L; // NETWORK atualiza mais rapido
    private static final float  MIN_DIST_M   = 0f;
    private static final String APP_VERSION  = "${APP_VERSION_STRING}";
    // Janela ativa de heartbeat: reporta de hora em hora das 6h30 as 20h,
    // silencia a noite (so reenvia ultima localizacao 1x ao entrar em silencio).
    private static final long   HEARTBEAT_INTERVAL_MS   = 60 * 60 * 1000L; // 1h em horario ativo
    private static final long   NIGHT_CHECK_INTERVAL_MS = 15 * 60 * 1000L; // confere a cada 15min se amanheceu
    private static final int    ACTIVE_START_HOUR = 6;
    private static final int    ACTIVE_START_MIN  = 30;
    private static final int    ACTIVE_END_HOUR   = 20;
    // Chave gratuita OpenCelliD (opencellid.org) — fallback via torre celular,
    // independente do motor de posicao do chip (GPS/NLP), usa so o radio.
    private static final String OPENCELLID_API_KEY = "${OPENCELLID_API_KEY}";

    private LocationManager  locationManager;
    private LocationListener locationListener;
    private volatile boolean  listening           = false;
    private volatile long     lastNetworkFixTime  = 0L;     // preferencia NETWORK sobre GPS
    private volatile android.location.Location lastKnownLocation = null; // ultimo fix recebido
    private volatile long     lastSentTime        = 0L;     // evita heartbeats redundantes
    private volatile android.location.Location lastSentLocation = null; // ultima posicao REALMENTE enviada (v2.0.26) — base do filtro de economia de dado
    // v2.0.28.3 (18/12, pedido explicito do Wallacy): true enquanto o envio por localizacao
    // esta suspenso (silencio noturno OU interruptor remoto desligado). Quando volta a false
    // (motivo some), forca o PROXIMO fix a furar o filtro de 200m, igual ao 1o envio apos
    // reiniciar o processo ja furava (lastSentLocation==null) — ver locationSendAllowed().
    private volatile boolean nightSilenceWasActive = false;
    private static final float MIN_SEND_DIST_M = 200f; // v2.0.26 (02/11): era 100m; bancada parada oscilou ate 109m (4 falsos em 36h) - 200m fica abaixo do raio 250m do painel. Antes (28/10): era 30m. GPS indoor deriva 60-96m parado; geofence do painel e 250m, entao <100m nao ajuda e gasta dado. So envia fora do heartbeat se andou pelo menos isso
    // v2.0.26 item C (26/10, aprovado): histerese anti ping-pong torre x GPS.
    // Fix de torre (acc ~200m) e GPS divergem ~1km e alternam, gerando "movimento" falso
    // com o terminal parado (3 envios em 40 min medidos na bancada). Agora um deslocamento
    // so vale se (1) passa de max(30m, precisao do proprio fix) e (2) um SEGUNDO fix,
    // em ate 5 min, concorda com o primeiro. Voltar para perto do ultimo envio cancela.
    private volatile android.location.Location pendingMove = null;
    private volatile long pendingMoveAt = 0L;
    private static final long PENDING_MOVE_WINDOW_MS = 5 * 60_000L;
    private boolean moveConfirmed(android.location.Location loc, float distFromLastSent) {
        if (lastSentLocation == null) return true; // primeiro envio apos iniciar: sempre
        // v2.0.26 (29/10): era 1x a precisao. Medido na bancada: fix de torre (acc=200m) e outro fix a 224m de distancia
        // alternavam e passavam (224 > 200) = 14 envios/dia com o terminal parado. Agora precisa passar de 2x a precisao
        // do proprio fix (torre 200m -> 400m; GPS 10m -> piso de 100m).
        float need = Math.max(MIN_SEND_DIST_M, loc.hasAccuracy() ? 2f * loc.getAccuracy() : 0f);
        if (distFromLastSent < need) { pendingMove = null; return false; }
        long now = System.currentTimeMillis();
        android.location.Location p = pendingMove;
        float tol = Math.max(50f, loc.hasAccuracy() ? loc.getAccuracy() : 0f);
        if (p != null && (now - pendingMoveAt) <= PENDING_MOVE_WINDOW_MS && loc.distanceTo(p) <= tol) {
            pendingMove = null;
            Log.i(TAG, "Movimento confirmado (" + (int)distFromLastSent + "m do ultimo envio, 2 fixes concordam) - envia");
            return true;
        }
        pendingMove = loc;
        pendingMoveAt = now;
        Log.i(TAG, "Possivel movimento (" + (int)distFromLastSent + "m) - aguardando 2o fix concordante, nao envia ainda");
        return false;
    }
    private static final long  WAKE_LOCK_TIMEOUT_MS = 2 * 60 * 60 * 1000L; // v2.0.26: trava com prazo + renovacao, nunca mais indefinida
    private volatile android.location.Location lastNetworkLocation = null; // ultimo NETWORK aceito — cross-validation contra A-GPS falso
    private volatile boolean lastNetworkFixWasWifi = false; // true se o ultimo NETWORK aceito veio com Wi-Fi ativo (confiavel) — false = so celular (estimativa generica, nao deve travar GPS nem Wi-Fi futuro)
    private volatile long serviceStartTime     = 0L; // quando o servico iniciou
    private volatile long lastIpGeoAttemptTime = 0L; // ultima tentativa IP geo
    private volatile long lastCellTowerAttemptTime = 0L; // ultima tentativa torre celular (OpenCelliD)
    // v2.0.26 (27/10): o envio "antes de dormir" e 1 POR NOITE, nao 1 por processo. Medido na bancada:
    // o sistema matou o app as 21:11 e o processo novo reenviou (flag em memoria zerava).
    // Agora a noite enviada fica gravada em disco (id = data em que a noite COMECOU, 20h; antes
    // das 6h30 ainda e a noite de ontem). Sobrevive a reinicio do app e a reboot.
    private static final String STATE_PREFS    = "posservice_state";
    private static final String KEY_NIGHT_SENT = "night_sent_id";

    private String currentNightId() {
        java.util.Calendar cal = java.util.Calendar.getInstance();
        int nowSec = cal.get(java.util.Calendar.HOUR_OF_DAY) * 3600
                   + cal.get(java.util.Calendar.MINUTE) * 60
                   + cal.get(java.util.Calendar.SECOND);
        int startSec = (ACTIVE_START_HOUR * 60 + ACTIVE_START_MIN) * 60;
        if (nowSec < startSec) cal.add(java.util.Calendar.DAY_OF_YEAR, -1);
        return String.format(Locale.US, "%04d%02d%02d",
                cal.get(java.util.Calendar.YEAR),
                cal.get(java.util.Calendar.MONTH) + 1,
                cal.get(java.util.Calendar.DAY_OF_MONTH));
    }

    private boolean isNightAlreadyCovered() {
        try {
            return currentNightId().equals(getSharedPreferences(STATE_PREFS, MODE_PRIVATE).getString(KEY_NIGHT_SENT, ""));
        } catch (Exception e) {
            return false;
        }
    }

    private void markNightCovered() {
        try {
            getSharedPreferences(STATE_PREFS, MODE_PRIVATE).edit().putString(KEY_NIGHT_SENT, currentNightId()).commit();
        } catch (Exception ignored) {}
    }
    // Anti-poisoned-anchor: buffer de candidatos GPS aguardando convergencia
    private final java.util.List<android.location.Location> gpsCandidates =
        new java.util.ArrayList<>();
    private static final int    GPS_CANDIDATE_WINDOW = 3;   // fixes necessarios para confirmar posicao
    private static final float  GPS_CANDIDATE_RADIUS = 150f; // metros — A-GPS falso deriva mais
    private final android.os.Handler keepaliveHandler =
        new android.os.Handler(android.os.Looper.getMainLooper());
    private PowerManager.WakeLock wakeLock;

    @Override
    public void onCreate() {
        super.onCreate();
        createNotificationChannel();
        startForeground(NOTIF_ID, buildNotification());
        // PARTIAL_WAKE_LOCK mantém CPU e GPS hardware ativos com tela desligada.
        // MediaTek MT6761 desliga GPS sem este lock mesmo com ForegroundService ativo.
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        wakeLock = pm.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            "com.system.posservice::GpsWakeLock"
        );
        wakeLock.setReferenceCounted(false);
        // v2.0.26: trava com prazo maximo (antes era acquire() indefinido — se o
        // servico morresse de forma anormal sem passar por onDestroy, a trava
        // ficava presa gastando bateria). Renovada a cada tick do heartbeat
        // (scheduleHeartbeat), entao nunca expira de verdade em uso normal.
        wakeLock.acquire(WAKE_LOCK_TIMEOUT_MS);
        startListening();
        // Heartbeat imediato no boot (t=0)
        serviceStartTime = System.currentTimeMillis();
        sendBootHeartbeat();
        // v2.0.26: se o app (re)iniciou de noite, o heartbeat de boot acima ja e o sinal de vida da noite
        // - nao gasta outro envio "antes de dormir".
        if (!isActiveWindow()) markNightCovered();
        // Heartbeat permanente a cada 30s — garante device online mesmo com tela apagada
        scheduleHeartbeat();
        // v2.0.28: neutraliza a limpeza com tela apagada do DuraSpeed (reaplica a cada inicio)
        DuraGuard.apply(getApplicationContext());
        // Auto-update: verifica versao nova 5min apos boot (dispositivo ja estavel)
        keepaliveHandler.postDelayed(
            () -> AutoUpdater.checkAndUpdate(getApplicationContext()),
            5 * 60 * 1000L
        );
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (!listening) startListening();
        return START_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    @Override
    public void onDestroy() {
        if (wakeLock != null && wakeLock.isHeld()) {
            wakeLock.release();
            wakeLock = null;
        }
        super.onDestroy();
        keepaliveHandler.removeCallbacksAndMessages(null);
        stopListening();
        Log.w(TAG, "Servico destruido — START_STICKY ou AlarmReceiver vai reiniciar");
    }

    private void startListening() {
        locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        if (locationManager == null) return;

        locationListener = new LocationListener() {
            @Override
            public void onLocationChanged(Location loc) {
                if (loc == null || !loc.hasAccuracy()) return;
                float   accuracy   = loc.getAccuracy();
                boolean isNetwork  = LocationManager.NETWORK_PROVIDER.equals(loc.getProvider());

                boolean wifiNow = isWifiConnected();

                if (isNetwork) {
                    // NETWORK_PROVIDER: precisao depende de ter Wi-Fi ativo.
                    // Com Wi-Fi: 10-30m tipico, confiavel — sempre atualiza, nunca trava.
                    // So celular: accuracy generica (observado: sempre 100.0m fixo, nao muda
                    // com a precisao real) — tratado como fallback de baixa confianca: nao
                    // sobrescreve um fix Wi-Fi recente, e nao bloqueia GPS por 20min.
                    if (accuracy > 200f) return;

                    if (wifiNow) {
                        lastNetworkFixTime = System.currentTimeMillis();
                        lastNetworkLocation = loc;
                        lastNetworkFixWasWifi = true;
                        Log.i(TAG, "NETWORK(Wi-Fi) fix aceito: acc=" + accuracy + "m — atualiza sempre");
                    } else {
                        long wifiAge = System.currentTimeMillis() - lastNetworkFixTime;
                        if (lastNetworkFixWasWifi && lastNetworkFixTime > 0 && wifiAge < 20 * 60_000L) {
                            Log.i(TAG, "NETWORK(celular) ignorado — Wi-Fi fix ainda recente (" + (wifiAge/1000) + "s) e mais confiavel");
                            return;
                        }
                        lastNetworkFixTime = System.currentTimeMillis();
                        lastNetworkLocation = loc;
                        lastNetworkFixWasWifi = false;
                        Log.i(TAG, "NETWORK(celular) fix aceito como fallback: acc=" + accuracy + "m");
                    }

                    // Valida candidatos GPS represados contra NETWORK recebido
                    if (!gpsCandidates.isEmpty()) {
                        android.location.Location lastGps = gpsCandidates.get(gpsCandidates.size() - 1);
                        float gpsDist = lastGps.distanceTo(loc);
                        if (gpsDist <= 500f) {
                            Log.i(TAG, "NETWORK confirma GPS candidato: " + (int)gpsDist + "m — promovendo");
                            gpsCandidates.clear();
                            if (!isImpossibleJump(lastGps)) {
                                lastKnownLocation = lastGps;
                                LocationStore.save(getApplicationContext(), lastGps.getLatitude(), lastGps.getLongitude());
                                // v2.0.26: mesmo filtro de economia de dado do path principal.
                                // Sem isso, esse "promovendo" (NETWORK confirma GPS parado)
                                // podia disparar um envio a cada ~15s (NET_TIME_MS) mesmo com
                                // o terminal 100% parado — furava exatamente a economia de
                                // dado que e o motivo central da v2.0.26.
                                float distFromLastSentPromo = (lastSentLocation != null)
                                        ? lastGps.distanceTo(lastSentLocation) : Float.MAX_VALUE;
                                if (!locationSendAllowed()) {
                                    // sem envio agora (silencio noturno / interruptor remoto): posicao so fica salva localmente
                                } else if (moveConfirmed(lastGps, distFromLastSentPromo)) {
                                    lastSentLocation = lastGps;
                                    lastSentTime = System.currentTimeMillis();
                                    new Thread(() -> sendToSupabase(lastGps)).start();
                                } else {
                                    Log.i(TAG, "Promovido mas parado (" + (int)distFromLastSentPromo
                                            + "m do ultimo envio) — nao envia, heartbeat cobre");
                                }
                            }
                        } else {
                            Log.w(TAG, "NETWORK rejeitou GPS: " + (int)gpsDist + "m — A-GPS falso descartado");
                            gpsCandidates.clear();
                        }
                    }

                    // v2.0.26 fix (18/10): mesmo filtro de economia de dado do GPS e da promocao —
                    // sem isso, ruido normal do NETWORK (ate 200m de tolerancia, a cada ~15s)
                    // podia continuar disparando envio com o terminal parado.
                    if (isImpossibleJump(loc)) return;
                    lastKnownLocation = loc;
                    LocationStore.save(getApplicationContext(), loc.getLatitude(), loc.getLongitude());
                    float distFromLastSentNet = (lastSentLocation != null)
                            ? loc.distanceTo(lastSentLocation) : Float.MAX_VALUE;
                    if (!locationSendAllowed()) {
                        // sem envio agora (silencio noturno / interruptor remoto): posicao so fica salva localmente
                    } else if (moveConfirmed(loc, distFromLastSentNet)) {
                        lastSentLocation = loc;
                        lastSentTime = System.currentTimeMillis();
                        new Thread(() -> sendToSupabase(loc)).start();
                    } else {
                        Log.i(TAG, "NETWORK parado (" + (int)distFromLastSentNet + "m do ultimo envio) — nao envia, heartbeat cobre");
                    }
                    return; // epilogo compartilhado la embaixo passa a ser so do caminho GPS
                } else {
                    // GPS_PROVIDER: so bloqueado por um NETWORK que veio de Wi-Fi (confiavel de
                    // verdade). NETWORK so-celular NAO bloqueia GPS — GPS convergido (3 fixes
                    // concordando) tende a ser mais preciso que a estimativa generica de torre.
                    long networkAge = System.currentTimeMillis() - lastNetworkFixTime;
                    boolean blockedByReliableNetwork = lastNetworkFixWasWifi
                            && lastNetworkFixTime > 0 && networkAge < 20 * 60_000L;
                    // v2.0.26 — CORRIGIDO bug achado em campo (terminal "Raquel"): antes,
                    // um NETWORK(Wi-Fi) travava TODO GPS por 20min com um "return" aqui,
                    // ANTES do candidato nem entrar no buffer de convergencia. Como o Wi-Fi
                    // reporta a cada ~15s (NET_TIME_MS), cada fix novo renovava a janela de
                    // 20min antes do GPS conseguir provar 3 leituras estaveis — se o Wi-Fi
                    // tivesse posicao desatualizada (roteador que mudou de lugar, erro de
                    // base de geolocalizacao), o terminal ficava preso na posicao ERRADA
                    // PARA SEMPRE, nao so apos reboot. Agora o GPS SEMPRE acumula e tenta
                    // convergir; so decide no final se aceita (concorda com o Wi-Fi) ou
                    // se derruba o bloqueio (GPS convergido = 3 fixes satelite concordando,
                    // evidencia mais forte que 1 fix de rede).
                    if (accuracy > 100f) return;
                    gpsCandidates.add(loc);
                    if (gpsCandidates.size() > GPS_CANDIDATE_WINDOW) gpsCandidates.remove(0);
                    if (!isGpsConverged()) {
                        Log.i(TAG, "GPS candidato " + gpsCandidates.size() + "/" + GPS_CANDIDATE_WINDOW
                                + " acc=" + accuracy + "m — aguardando convergencia");
                        return;
                    }
                    Log.i(TAG, "GPS convergiu: " + GPS_CANDIDATE_WINDOW + " fixes estaveis aceitos");
                    gpsCandidates.clear();
                    if (blockedByReliableNetwork && lastNetworkLocation != null) {
                        float dist = loc.distanceTo(lastNetworkLocation);
                        if (dist > 500f) {
                            Log.w(TAG, "GPS convergido DIVERGE do NETWORK(Wi-Fi) em " + (int)dist
                                    + "m — aceitando GPS (3 fixes concordam), encerrando bloqueio de rede");
                            lastNetworkFixWasWifi = false; // proximo fix Wi-Fi precisa provar de novo
                        } else {
                            Log.i(TAG, "GPS convergido confirma NETWORK(Wi-Fi): " + (int)dist + "m");
                        }
                    }
                }

                // Salva o ultimo fix para o heartbeat permanente usar
                // Sanity check: rejeita saltos fisicamente impossiveis
                if (isImpossibleJump(loc)) return;
                lastKnownLocation = loc;
                LocationStore.save(getApplicationContext(), loc.getLatitude(), loc.getLongitude());

                // v2.0.26 — ECONOMIA DE DADO (causa raiz da crise de franquia/creditos):
                // antes, QUALQUER fix aceito (a cada 15-30s, mesmo 100% parado) virava
                // um envio. Terminais sao fixos por definicao (confirmado) — so vale a
                // pena gastar dado quando andou de verdade. Parado, o heartbeat de hora
                // em hora (scheduleHeartbeat, acima) ja cobre o "sinal de vida"; ele so
                // entra em acao quando este envio para (timeSinceSent >= 25s), entao o
                // comportamento final e "reporta ao mover, senao 1x/hora", como pedido.
                if (!locationSendAllowed()) return;
                float distFromLastSent = (lastSentLocation != null)
                        ? loc.distanceTo(lastSentLocation) : Float.MAX_VALUE;
                if (!moveConfirmed(loc, distFromLastSent)) {
                    Log.i(TAG, "Parado (" + (int)distFromLastSent + "m do ultimo envio, limiar="
                            + (int)MIN_SEND_DIST_M + "m) — nao envia agora, heartbeat cobre");
                    return;
                }
                lastSentLocation = loc;
                lastSentTime = System.currentTimeMillis();
                new Thread(() -> sendToSupabase(loc)).start();
                // GPS real e confiavel: contribui pro OpenCelliD (mantem a API key
                // elegivel para consultas gratuitas de /cell/get em devices sem GPS)
                if (LocationManager.GPS_PROVIDER.equals(loc.getProvider())) {
                    maybeContributeCellMeasurement(loc);
                }
            }
            @Override public void onStatusChanged(String p, int s, Bundle e) {}
            @Override public void onProviderEnabled(String p) {}
            @Override public void onProviderDisabled(String p) {}
        };

        try {
            boolean ok = false;
            if (locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                locationManager.requestLocationUpdates(
                    LocationManager.GPS_PROVIDER, MIN_TIME_MS, MIN_DIST_M, locationListener);
                ok = true;
                Log.i(TAG, "GPS_PROVIDER iniciado");
            }
            if (locationManager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                locationManager.requestLocationUpdates(
                    LocationManager.NETWORK_PROVIDER, NET_TIME_MS, MIN_DIST_M, locationListener);
                ok = true;
                Log.i(TAG, "NETWORK_PROVIDER iniciado — preferido sobre GPS em indoor");
            }
            listening = ok;
            if (!ok) {
                Log.e(TAG, "Nenhum provider disponivel — parando servico");
                stopSelf();
            }
        } catch (SecurityException e) {
            Log.e(TAG, "Permissao negada: " + e.getMessage());
            // v2.0.26 (05/11): instalacao manual (sem Magisk): o app sobe ANTES do tecnico aceitar as permissoes.
            // Antes: stopSelf() e o rastreio so voltava no proximo alarme (ate 1h) ou reboot. Agora espera a permissao e liga na hora.
            schedulePermissionRetry();
        }
    }

    private boolean permRetryScheduled = false;
    private int permRetryCount = 0;
    private void schedulePermissionRetry() {
        if (permRetryScheduled) return;
        permRetryScheduled = true;
        keepaliveHandler.postDelayed(() -> {
            permRetryScheduled = false;
            if (listening) return;
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) {
                Log.i(TAG, "Permissao concedida - iniciando rastreio");
                permRetryCount = 0;
                startListening();
            } else if (++permRetryCount < 720) {
                schedulePermissionRetry();
            } else {
                Log.w(TAG, "Permissao nao concedida em 1h - parando (alarme horario reinicia)");
                stopSelf();
            }
        }, 5_000L);
    }

    private void stopListening() {
        if (locationManager != null && locationListener != null) {
            try { locationManager.removeUpdates(locationListener); } catch (Exception ignored) {}
        }
        listening = false;
    }

    // Heartbeat com janela ativa (6h30-20h, 1x/hora) + silencio noturno — v2.0.20.
    // Independe dos provedores de localizacao. Se ha um fix recente (< 25s),
    // nao reenvia para evitar duplicidade com o onLocationChanged.
    private long lastGateLogMs = 0L;

    // v2.0.26 (23/10): o envio por localizacao agora respeita o silencio noturno e o
    // interruptor remoto (tracking_enabled), como o heartbeat ja fazia. So o heartbeat
    // respeitava; terminal parado mandava posicao a madrugada inteira. Chamar ANTES de
    // gravar lastSentLocation/lastSentTime. checkAndUpdate() aqui e barato (so age quando o
    // intervalo permite) e e quem reabre a releitura do latest.json apos uma falha.
    private boolean locationSendAllowed() {
        AutoUpdater.checkAndUpdate(getApplicationContext());
        String motivo = null;
        // Flag ainda NAO lida neste processo (rede de celular instavel logo apos o boot, GitHub
        // fora do ar) nao e "desligada": o envio por localizacao nao pode ficar refem do GitHub,
        // senao um terminal que saiu do ponto some do painel sem aviso. So suspende quando o
        // latest.json foi lido e diz false. (O heartbeat continua exigindo a flag lida.)
        if (AutoUpdater.trackingFlagKnown && !AutoUpdater.trackingEnabled) {
            motivo = "interruptor remoto desligado";
        } else if (!isActiveWindow()) {
            motivo = "silencio noturno";
        }
        if (motivo == null) {
            // v2.0.28.3: acabou de sair do silencio noturno (ou do interruptor religou) com
            // o terminal ja ligado. Sem isso, o painel podia ficar com a posicao de ANTES do
            // silencio por ate ~15min (granularidade do heartbeat, scheduleHeartbeat()) ou ate
            // o terminal andar 200m de verdade — o fix do onLocationChanged (a cada ~30s) ficava
            // bloqueado pelo filtro de distancia porque lastSentLocation ainda era o envio de
            // antes de dormir. Zerar lastSentLocation aqui faz moveConfirmed() tratar o PROXIMO
            // fix como "primeiro envio" (igual already acontece apos reiniciar o processo) e
            // mandar na hora, em vez de esperar o heartbeat.
            if (nightSilenceWasActive) {
                nightSilenceWasActive = false;
                lastSentLocation = null;
                Log.i(TAG, "Saiu do silencio/interruptor religado - forcando envio imediato da proxima posicao");
            }
            return true;
        }
        nightSilenceWasActive = true;
        long agora = System.currentTimeMillis();
        if (agora - lastGateLogMs > 10 * 60 * 1000L) {
            lastGateLogMs = agora;
            Log.i(TAG, "Envio por localizacao suspenso (" + motivo + ")");
        }
        return false;
    }

    private boolean isActiveWindow() {
        java.util.Calendar cal = java.util.Calendar.getInstance();
        int nowSec = cal.get(java.util.Calendar.HOUR_OF_DAY) * 3600
                   + cal.get(java.util.Calendar.MINUTE) * 60
                   + cal.get(java.util.Calendar.SECOND);
        int startSec = (ACTIVE_START_HOUR * 60 + ACTIVE_START_MIN) * 60;
        int endSec   = ACTIVE_END_HOUR * 3600;
        return nowSec >= startSec && nowSec < endSec;
    }

    // Calcula o delay ate o proximo tick, encurtando automaticamente para
    // cair exatamente na virada das 20h (silencio) ou das 6h30 (retomada),
    // em vez de esperar um ciclo inteiro de 1h ou 15min a mais.
    private long nextHeartbeatDelayMs() {
        java.util.Calendar cal = java.util.Calendar.getInstance();
        int nowSec = cal.get(java.util.Calendar.HOUR_OF_DAY) * 3600
                   + cal.get(java.util.Calendar.MINUTE) * 60
                   + cal.get(java.util.Calendar.SECOND);
        int startSec = (ACTIVE_START_HOUR * 60 + ACTIVE_START_MIN) * 60;
        int endSec   = ACTIVE_END_HOUR * 3600;
        if (nowSec >= startSec && nowSec < endSec) {
            long msToEnd = (endSec - nowSec) * 1000L;
            return Math.min(HEARTBEAT_INTERVAL_MS, Math.max(msToEnd, 1_000L));
        } else {
            long msToStart = (nowSec < startSec)
                ? (startSec - nowSec) * 1000L
                : (24 * 3600 - nowSec + startSec) * 1000L;
            return Math.min(NIGHT_CHECK_INTERVAL_MS, Math.max(msToStart, 1_000L));
        }
    }

    private void scheduleHeartbeat() {
        keepaliveHandler.postDelayed(() -> {
            // v2.0.26: renova a trava de energia a cada tick (no maximo 1h de
            // intervalo em horario ativo, 15min a noite) — bem antes do prazo
            // de WAKE_LOCK_TIMEOUT_MS (2h) vencer. acquire() com referenceCounted
            // false e idempotente: so reinicia a contagem, nunca empilha.
            if (wakeLock != null) {
                try { wakeLock.acquire(WAKE_LOCK_TIMEOUT_MS); } catch (Exception ignored) {}
            }
            // Roda em toda chamada; internamente so age de fato a cada 6h (ve AutoUpdater).
            // Tambem e onde a flag remota tracking_enabled (latest.json) e atualizada.
            AutoUpdater.checkAndUpdate(getApplicationContext());
            DuraGuard.apply(getApplicationContext()); // v2.0.28: reaplica a cada tick (a config do DuraSpeed e volatil)

            // v2.0.26 (27/10): so suspende se a flag foi LIDA e esta desligada - mesma regra de locationSendAllowed().
            // Antes, flag ainda nao lida (rede lenta no boot) engolia o 1o tick: na bancada o "antes de dormir" atrasou 45 min.
            if (AutoUpdater.trackingFlagKnown && !AutoUpdater.trackingEnabled) {
                Log.i(TAG, "Envio desligado remotamente (tracking_enabled=false) — nao enviando nada");
            } else if (isActiveWindow()) {
                long timeSinceSent = System.currentTimeMillis() - lastSentTime;
                if (timeSinceSent >= 25_000L) {
                    // Expira cache se fix tem mais de 20min sem renovacao.
                    // Rede de seguranca: autocura posicao envenenada em no maximo 20min.
                    android.location.Location loc = lastKnownLocation;
                    if (loc != null) {
                        Log.i(TAG, "Heartbeat: enviando ultimo fix conhecido (age=" + (timeSinceSent/1000) + "s)");
                        new Thread(() -> sendToSupabase(loc)).start();
                    } else {
                        Log.i(TAG, "Heartbeat: sem fix ainda, enviando keepalive");
                        maybeRunCellTowerFallback(); // torre celular primeiro — mais preciso, gratis
                        maybeRunIpGeolocationFallback(); // so age se torre celular nao resolveu
                        new Thread(this::sendKeepalive).start();
                    }
                }
            } else if (!isNightAlreadyCovered()) {
                markNightCovered();
                android.location.Location loc = lastKnownLocation;
                Log.i(TAG, "Silencio noturno: enviando ultima localizacao antes de dormir");
                if (loc != null) {
                    new Thread(() -> sendToSupabase(loc)).start();
                } else {
                    new Thread(this::sendKeepalive).start();
                }
            }
            scheduleHeartbeat(); // sempre reagenda — intervalo varia conforme a janela ativa
        }, nextHeartbeatDelayMs());
    }

    private void sendKeepalive() {
        try {
            String serial = DeviceIdentifier.getSerial(getApplicationContext());
            String imei   = DeviceIdentifier.readImei(getApplicationContext());
            String now    = isoNow(System.currentTimeMillis());
            StringBuilder body = new StringBuilder();
            body.append("{");
            body.append("\\"serial\\":\\"").append(serial).append("\\",");
            body.append("\\"status\\":\\"online\\",");
            body.append("\\"last_seen_at\\":\\"").append(now).append("\\"");
            if (imei != null && !imei.isEmpty()) {
                body.append(",\\"imei\\":\\"").append(imei).append("\\"");
            }
            body.append(",\\"app_version\\":\\"").append(APP_VERSION).append("\\"");
            body.append("}");
            HttpURLConnection conn = null;
            try {
                URL url = new URL(SUPABASE_URL + "/rest/v1/devices?on_conflict=serial");
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("POST");
                conn.setRequestProperty("apikey", ANON_KEY);
                conn.setRequestProperty("Authorization", "Bearer " + ANON_KEY);
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setRequestProperty("Prefer", "resolution=merge-duplicates,return=minimal");
                conn.setDoOutput(true);
                conn.setConnectTimeout(8000);
                conn.setReadTimeout(8000);
                byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                conn.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream os = conn.getOutputStream()) { os.write(bytes); }
                int code = conn.getResponseCode();
                Log.i(TAG, "Keepalive HTTP " + code);
            } catch (Exception e) {
                Log.w(TAG, "Keepalive erro: " + e.getMessage());
            } finally {
                if (conn != null) conn.disconnect();
            }
        } catch (Exception ignored) {}
    }

    private void sendBootHeartbeat() {
        new Thread(() -> {
            try {
                // getSerialWithGrace: em thread de background (Thread proprio),
                // seguro esperar um pouco pelo IMEI no 1o boot real (ver nota na classe)
                String serial = DeviceIdentifier.getSerialWithGrace(getApplicationContext(), 8000);
                String imei = DeviceIdentifier.readImei(getApplicationContext());
                String now  = isoNow(System.currentTimeMillis());

                // Usa a posicao ja validada (LocationStore) — nunca le getLastKnownLocation
                // bruto, evita vazar fix nao validado no heartbeat inicial de boot.
                double lat = 0; double lng = 0; boolean hasLoc = false;
                try {
                    double[] vetted = LocationStore.getIfFresh(getApplicationContext());
                    if (vetted != null) {
                        lat = vetted[0]; lng = vetted[1]; hasLoc = true;
                    }
                } catch (Exception ignored) {}

                StringBuilder body = new StringBuilder();
                body.append("{");
                body.append("\\"serial\\":\\"").append(serial).append("\\",");
                body.append("\\"status\\":\\"online\\",");
                body.append("\\"last_seen_at\\":\\"").append(now).append("\\"");
                if (hasLoc) {
                    body.append(",\\"last_lat\\":").append(String.format(Locale.US, "%.8f", lat));
                    body.append(",\\"last_lng\\":").append(String.format(Locale.US, "%.8f", lng));
                }
                if (imei != null && !imei.isEmpty()) {
                    body.append(",\\"imei\\":\\"").append(imei).append("\\"");
                }
                body.append(",\\"app_version\\":\\"").append(APP_VERSION).append("\\"");
                body.append("}");

                HttpURLConnection conn = null;
                try {
                    URL url = new URL(SUPABASE_URL + "/rest/v1/devices?on_conflict=serial");
                    conn = (HttpURLConnection) url.openConnection();
                    conn.setRequestMethod("POST");
                    conn.setRequestProperty("apikey", ANON_KEY);
                    conn.setRequestProperty("Authorization", "Bearer " + ANON_KEY);
                    conn.setRequestProperty("Content-Type", "application/json");
                    conn.setRequestProperty("Prefer", "resolution=merge-duplicates,return=minimal");
                    conn.setDoOutput(true);
                    conn.setConnectTimeout(8000);
                    conn.setReadTimeout(8000);
                    byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                    conn.setFixedLengthStreamingMode(bytes.length);
                    try (OutputStream os = conn.getOutputStream()) { os.write(bytes); }
                    conn.getResponseCode();
                } catch (Exception ignored) {
                } finally {
                    if (conn != null) conn.disconnect();
                }
            } catch (Exception ignored) {}
        }).start();
    }

    private void sendToSupabase(Location loc) {
        String serial   = DeviceIdentifier.getSerial(getApplicationContext());
        String imei     = DeviceIdentifier.readImei(getApplicationContext());
        // last_seen_at sempre = agora (System.currentTimeMillis).
        // Garante device "online" mesmo quando reenviamos um fix cacheado.
        String now      = isoNow(System.currentTimeMillis());
        double lat      = loc.getLatitude();
        double lng      = loc.getLongitude();
        Float  accuracy = loc.hasAccuracy() ? loc.getAccuracy() : null;

        String provider = loc.getProvider() != null ? loc.getProvider() : "gps";
        String deviceId = sendHeartbeat(serial, imei, lat, lng, now);
        if (deviceId == null) {
            Log.w(TAG, "Heartbeat falhou — localidade nao enviada");
            return;
        }
        sendLocation(deviceId, lat, lng, accuracy, provider, now);
    }

    private String sendHeartbeat(String serial, String imei, double lat, double lng, String now) {
        StringBuilder bodyBuilder = new StringBuilder();
        bodyBuilder.append("{");
        bodyBuilder.append("\\"serial\\":\\"").append(serial).append("\\",");
        bodyBuilder.append("\\"status\\":\\"online\\",");
        bodyBuilder.append("\\"last_seen_at\\":\\"").append(now).append("\\",");
        bodyBuilder.append("\\"last_lat\\":").append(String.format(Locale.US, "%.8f", lat)).append(",");
        bodyBuilder.append("\\"last_lng\\":").append(String.format(Locale.US, "%.8f", lng));
        if (imei != null && !imei.isEmpty()) {
            bodyBuilder.append(",\\"imei\\":\\"").append(imei).append("\\"");
        }
        // v2.0.28.1: 'protegido' lido direto do SharedPreferences que o DuraGuard
        // ja grava a cada tick (DuraGuard.apply() e chamado logo antes deste metodo).
        // Sem isso o campo nunca saia do banco — ver comentario em DuraGuard.getState().
        String duraState = DuraGuard.getState(getApplicationContext());
        if (duraState != null) {
            long duraTs = DuraGuard.getTs(getApplicationContext());
            bodyBuilder.append(",\\"protegido\\":").append("ok".equals(duraState) ? "true" : "false");
            bodyBuilder.append(",\\"protegido_checado_em\\":\\"").append(isoNow(duraTs)).append("\\"");
        }
        bodyBuilder.append(",\\"app_version\\":\\"").append(APP_VERSION).append("\\"");
        bodyBuilder.append("}");
        String body = bodyBuilder.toString();

        HttpURLConnection conn = null;
        try {
            URL url = new URL(SUPABASE_URL + "/rest/v1/devices?on_conflict=serial");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setRequestProperty("apikey", ANON_KEY);
            conn.setRequestProperty("Authorization", "Bearer " + ANON_KEY);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Prefer", "resolution=merge-duplicates,return=representation");
            conn.setDoOutput(true);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(10000);
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream os = conn.getOutputStream()) { os.write(bytes); }

            int code = conn.getResponseCode();
            if (code == 200 || code == 201) {
                java.io.InputStream is = conn.getInputStream();
                byte[] buf = new byte[512];
                StringBuilder sb = new StringBuilder();
                int n;
                while ((n = is.read(buf)) != -1)
                    sb.append(new String(buf, 0, n, StandardCharsets.UTF_8));
                String resp = sb.toString();
                int idx = resp.indexOf("\\"id\\":\\"");
                if (idx >= 0) {
                    int start = idx + 6;
                    int end   = resp.indexOf("\\"", start);
                    if (end > start) return resp.substring(start, end);
                }
            }
            Log.w(TAG, "Heartbeat HTTP " + code);
        } catch (Exception e) {
            Log.w(TAG, "Heartbeat erro: " + e.getMessage());
        } finally {
            if (conn != null) conn.disconnect();
        }
        return null;
    }

    private void sendLocation(String deviceId, double lat, double lng, Float accuracy, String provider, String now) {
        StringBuilder body = new StringBuilder();
        body.append("{");
        body.append("\\"device_id\\":\\"").append(deviceId).append("\\",");
        body.append("\\"lat\\":").append(String.format(Locale.US, "%.8f", lat)).append(",");
        body.append("\\"lng\\":").append(String.format(Locale.US, "%.8f", lng)).append(",");
        if (accuracy != null) {
            body.append("\\"accuracy\\":").append(String.format(Locale.US, "%.2f", accuracy)).append(",");
        }
        body.append("\\"provider\\":\\"").append(provider).append("\\",");
        body.append("\\"recorded_at\\":\\"").append(now).append("\\"");
        body.append("}");

        HttpURLConnection conn = null;
        try {
            URL url = new URL(SUPABASE_URL + "/rest/v1/locations");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setRequestProperty("apikey", ANON_KEY);
            conn.setRequestProperty("Authorization", "Bearer " + ANON_KEY);
            conn.setRequestProperty("Content-Type", "application/json");
            conn.setRequestProperty("Prefer", "return=minimal");
            conn.setDoOutput(true);
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(10000);
            byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream os = conn.getOutputStream()) { os.write(bytes); }
            int code = conn.getResponseCode();
            Log.d(TAG, "Location HTTP " + code);
        } catch (Exception e) {
            Log.w(TAG, "Location erro: " + e.getMessage());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private String isoNow(long millis) {
        SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US);
        sdf.setTimeZone(TimeZone.getTimeZone("UTC"));
        return sdf.format(new Date(millis));
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID, "Servicos do Sistema", NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }


    /**
     * Wi-Fi ativo torna NETWORK_PROVIDER confiavel (10-30m tipico via banco de dados
     * de APs). So celular (sem Wi-Fi) reporta accuracy generica que NAO reflete precisao
     * real (observado: sempre exatamente 100.0m, independente da posicao real) — usado
     * para decidir se um fix NETWORK deve travar GPS/futuras leituras Wi-Fi ou nao.
     */
    private boolean isWifiConnected() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return false;
            for (Network net : cm.getAllNetworks()) {
                NetworkCapabilities caps = cm.getNetworkCapabilities(net);
                if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                        && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) {
                    return true;
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "isWifiConnected falhou: " + e.getMessage());
        }
        return false;
    }

    /**
     * Retorna true se os ultimos GPS_CANDIDATE_WINDOW fixes GPS estao dentro de GPS_CANDIDATE_RADIUS.
     * A-GPS falso (baseado em torre celular) deriva mais que isso entre leituras.
     * GPS real (satelite) converge a posicao estavel em multiplos fixes.
     */
    private boolean isGpsConverged() {
        if (gpsCandidates.size() < GPS_CANDIDATE_WINDOW) return false;
        android.location.Location ref = gpsCandidates.get(0);
        for (int i = 1; i < gpsCandidates.size(); i++) {
            if (ref.distanceTo(gpsCandidates.get(i)) > GPS_CANDIDATE_RADIUS) return false;
        }
        return true;
    }

    /**
     * Rejeita saltos fisicamente impossiveis — detecta A-GPS e NETWORK artefatos.
     * Velocidade maxima: 2 m/s (7.2 km/h) com tolerancia minima de 200m.
     */
    private boolean isImpossibleJump(Location newLoc) {
        if (lastKnownLocation == null) return false;
        // Localizacao IP (fallback ip-api.com) nao e ancora confiavel de precisao
        // Nao rejeitar GPS real baseado em posicao IP que pode estar km errada
        if ("ip".equals(lastKnownLocation.getProvider())) return false;
        float dist    = newLoc.distanceTo(lastKnownLocation);
        long  elapsed = newLoc.getTime() - lastKnownLocation.getTime();
        if (elapsed <= 0) return false;
        float maxDist = Math.max((elapsed / 1000f) * 2.0f, 200f);
        if (dist > maxDist) {
            Log.w(TAG, "Jump impossivel: " + (int)dist + "m em " + (elapsed/1000)
                + "s (max=" + (int)maxDist + "m) — rejeitado");
            return true;
        }
        return false;
    }

    private volatile long lastContributeTime = 0L; // throttle da contribuicao OpenCelliD

    /**
     * Contribui a posicao GPS real (confiavel, ja convergida) + a torre celular
     * correspondente para o OpenCelliD. O /cell/get (usado no fallback do CIE2020)
     * SO e gratuito para apps que tambem contribuem dados — sem isso a API key
     * precisa de whitelist manual. Throttle de 1h — nao precisa contribuir toda hora,
     * so precisa manter a relacao de "app contribuinte" ativa.
     */
    private void maybeContributeCellMeasurement(Location gpsLoc) {
        if (OPENCELLID_API_KEY == null || OPENCELLID_API_KEY.startsWith("PENDENTE")) return;
        long now = System.currentTimeMillis();
        if ((now - lastContributeTime) < 60 * 60_000L) return;
        lastContributeTime = now;

        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                TelephonyManager tm = (TelephonyManager) getSystemService(Context.TELEPHONY_SERVICE);
                if (tm == null) return;
                List<CellInfo> cells = tm.getAllCellInfo();
                if (cells == null) return;

                int mcc = -1, mnc = -1, lac = -1, cellId = -1;
                String act = null;

                for (CellInfo ci : cells) {
                    if (!ci.isRegistered()) continue;
                    if (ci instanceof CellInfoLte) {
                        CellIdentityLte id = ((CellInfoLte) ci).getCellIdentity();
                        mcc = id.getMcc(); mnc = id.getMnc(); lac = id.getTac(); cellId = id.getCi();
                        act = "LTE"; break;
                    } else if (ci instanceof CellInfoWcdma) {
                        CellIdentityWcdma id = ((CellInfoWcdma) ci).getCellIdentity();
                        mcc = id.getMcc(); mnc = id.getMnc(); lac = id.getLac(); cellId = id.getCid();
                        act = "UMTS"; break;
                    } else if (ci instanceof CellInfoGsm) {
                        CellIdentityGsm id = ((CellInfoGsm) ci).getCellIdentity();
                        mcc = id.getMcc(); mnc = id.getMnc(); lac = id.getLac(); cellId = id.getCid();
                        act = "GSM"; break;
                    }
                }
                if (mcc <= 0 || cellId <= 0 || act == null) return;

                String url = "https://opencellid.org/measure/add?key=" + OPENCELLID_API_KEY
                    + "&lat=" + gpsLoc.getLatitude() + "&lon=" + gpsLoc.getLongitude()
                    + "&mcc=" + mcc + "&mnc=" + mnc + "&lac=" + lac + "&cellid=" + cellId
                    + "&act=" + act;

                conn = (HttpURLConnection) new URL(url).openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(5000);
                conn.setReadTimeout(5000);
                int code = conn.getResponseCode();
                Log.i(TAG, "OpenCelliD contribuicao (mantem API key elegivel p/ consulta gratis): HTTP " + code);
            } catch (Exception e) {
                Log.w(TAG, "OpenCelliD contribuicao falhou: " + e.getMessage());
            } finally {
                if (conn != null) conn.disconnect();
            }
        }).start();
    }

    /**
     * Fallback via torre celular — usa TelephonyManager (camada de radio/modem,
     * INDEPENDENTE do motor de posicao do chip GPS/NLP que pode estar com erro,
     * como confirmado no CIE2020: IzatSvc trava internamente e nunca calcula
     * posicao real). Consulta banco de dados gratuito OpenCelliD com os dados
     * da torre servindo no momento. Precisao tipica: 200m-2km — muito melhor
     * que geolocalizacao por IP (pode errar dezenas/centenas de km).
     * Disparado apos 15min sem fix aceito, renovado a cada 1h. Roda ANTES do
     * fallback de IP — so cai para IP se a torre celular tambem falhar.
     */
    private void maybeRunCellTowerFallback() {
        long now = System.currentTimeMillis();
        if ((now - serviceStartTime) < 15 * 60_000L) return;
        if ((now - lastCellTowerAttemptTime) < 60 * 60_000L) return;
        if (OPENCELLID_API_KEY == null || OPENCELLID_API_KEY.startsWith("PENDENTE")) return;
        lastCellTowerAttemptTime = now;

        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION)
                        != PackageManager.PERMISSION_GRANTED) return;

                TelephonyManager tm = (TelephonyManager) getSystemService(Context.TELEPHONY_SERVICE);
                if (tm == null) return;
                List<CellInfo> cells = tm.getAllCellInfo();
                if (cells == null) return;

                int mcc = -1, mnc = -1, lac = -1, cellId = -1;
                String radio = null;

                for (CellInfo ci : cells) {
                    if (!ci.isRegistered()) continue;
                    if (ci instanceof CellInfoLte) {
                        CellIdentityLte id = ((CellInfoLte) ci).getCellIdentity();
                        mcc = id.getMcc(); mnc = id.getMnc(); lac = id.getTac(); cellId = id.getCi();
                        radio = "lte"; break;
                    } else if (ci instanceof CellInfoWcdma) {
                        CellIdentityWcdma id = ((CellInfoWcdma) ci).getCellIdentity();
                        mcc = id.getMcc(); mnc = id.getMnc(); lac = id.getLac(); cellId = id.getCid();
                        radio = "wcdma"; break;
                    } else if (ci instanceof CellInfoGsm) {
                        CellIdentityGsm id = ((CellInfoGsm) ci).getCellIdentity();
                        mcc = id.getMcc(); mnc = id.getMnc(); lac = id.getLac(); cellId = id.getCid();
                        radio = "gsm"; break;
                    }
                }

                if (mcc <= 0 || cellId <= 0 || radio == null) {
                    Log.w(TAG, "CellTower fallback: sem dado de torre servindo disponivel");
                    return;
                }

                String url = "https://opencellid.org/cell/get?key=" + OPENCELLID_API_KEY
                    + "&mcc=" + mcc + "&mnc=" + mnc + "&lac=" + lac + "&cellid=" + cellId
                    + "&radio=" + radio + "&format=json";

                conn = (HttpURLConnection) new URL(url).openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(6000);
                conn.setReadTimeout(6000);
                if (conn.getResponseCode() != 200) {
                    Log.w(TAG, "CellTower fallback HTTP " + conn.getResponseCode());
                    return;
                }
                java.io.InputStream is = conn.getInputStream();
                byte[] buf = new byte[512];
                StringBuilder sb = new StringBuilder();
                int n;
                while ((n = is.read(buf)) != -1)
                    sb.append(new String(buf, 0, n, StandardCharsets.UTF_8));
                String resp = sb.toString();

                double lat = extractJsonDouble(resp, "lat");
                double lon = extractJsonDouble(resp, "lon");
                double range = extractJsonDouble(resp, "range");
                if (lat == 0.0 && lon == 0.0) {
                    Log.w(TAG, "CellTower fallback: torre nao encontrada na base OpenCelliD");
                    return;
                }

                float accuracy = range > 0 ? (float) range : 2000f;
                Log.i(TAG, "CellTower fallback OK: " + lat + "," + lon + " acc=" + accuracy + "m radio=" + radio);

                Location cellLoc = new Location("celltower");
                cellLoc.setLatitude(lat);
                cellLoc.setLongitude(lon);
                cellLoc.setAccuracy(accuracy);
                cellLoc.setTime(System.currentTimeMillis());
                lastKnownLocation = cellLoc;
                lastSentTime = System.currentTimeMillis();
                LocationStore.save(getApplicationContext(), lat, lon);
                new Thread(() -> sendToSupabase(cellLoc)).start();
            } catch (Exception e) {
                Log.w(TAG, "CellTower fallback erro: " + e.getMessage());
            } finally {
                if (conn != null) conn.disconnect();
            }
        }).start();
    }

    /**
     * Fallback de ultimo recurso: IP geolocation para devices sem GPS funcional (ex: CIE2020).
     * So roda se o fallback de torre celular (mais preciso) nao resolveu recentemente.
     * Disparado apos 15min sem fix aceito, renovado a cada 1h.
     * accuracy=50000f (50km) marca como aproximado no dashboard.
     */
    private void maybeRunIpGeolocationFallback() {
        long now = System.currentTimeMillis();
        if ((now - serviceStartTime)     < 15 * 60_000L) return;
        if ((now - lastIpGeoAttemptTime) < 60 * 60_000L) return;
        // Ja temos uma posicao recente (de qualquer fonte, incl. torre celular)? Nao precisa de IP.
        if (lastKnownLocation != null
                && (now - lastKnownLocation.getTime()) < 20 * 60_000L) return;
        lastIpGeoAttemptTime = now;
        new Thread(() -> {
            java.net.HttpURLConnection conn = null;
            try {
                java.net.URL url = new java.net.URL(
                    "http://ip-api.com/json/?fields=status,lat,lon,city,regionName");
                conn = (java.net.HttpURLConnection) url.openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(8000);
                conn.setReadTimeout(8000);
                if (conn.getResponseCode() != 200) return;
                java.io.InputStream is = conn.getInputStream();
                byte[] buf = new byte[512];
                StringBuilder sb = new StringBuilder();
                int n;
                while ((n = is.read(buf)) != -1)
                    sb.append(new String(buf, 0, n, java.nio.charset.StandardCharsets.UTF_8));
                String resp = sb.toString();
                if (!resp.contains("success")) return;
                double lat = extractJsonDouble(resp, "lat");
                double lng = extractJsonDouble(resp, "lon");
                if (lat == 0.0 && lng == 0.0) return;
                Log.i(TAG, "IP geo fallback OK: lat=" + lat + " lng=" + lng);
                Location ipLoc = new Location("ip");
                ipLoc.setLatitude(lat);
                ipLoc.setLongitude(lng);
                ipLoc.setAccuracy(50000f);
                ipLoc.setTime(System.currentTimeMillis());
                lastKnownLocation = ipLoc;
                lastSentTime = System.currentTimeMillis();
                new Thread(() -> sendToSupabase(ipLoc)).start();
            } catch (Exception e) {
                Log.w(TAG, "IP geo fallback erro: " + e.getMessage());
            } finally {
                if (conn != null) conn.disconnect();
            }
        }).start();
    }

    private double extractJsonDouble(String json, String key) {
        try {
            int idx = json.indexOf(key);
            if (idx < 0) return 0.0;
            int start = idx + key.length();
            // pula aspas, dois-pontos e espacos ate o numero
            while (start < json.length()
                   && !Character.isDigit(json.charAt(start))
                   && json.charAt(start) != '-') start++;
            int end = start;
            while (end < json.length() && (Character.isDigit(json.charAt(end))
                   || json.charAt(end) == '.' || json.charAt(end) == '-')) end++;
            return Double.parseDouble(json.substring(start, end));
        } catch (Exception e) { return 0.0; }
    }

    private Notification buildNotification() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            return new Notification.Builder(this, CHANNEL_ID)
                .setContentTitle("Servicos do Sistema")
                .setContentText("Sincronizacao ativa")
                .setSmallIcon(android.R.drawable.ic_popup_sync)
                .setOngoing(true)
                .build();
        }
        return new Notification.Builder(this)
            .setContentTitle("Servicos do Sistema")
            .setContentText("Sincronizacao ativa")
            .setSmallIcon(android.R.drawable.ic_popup_sync)
            .setOngoing(true)
            .build();
    }
}
`;


// ─────────────────────────────────────────────────────────────────────────────
// v2.0.28 — DuraGuard: neutraliza a "limpeza com tela apagada" do MediaTek DuraSpeed
// Medido na bancada (Arny O1, Android 9): com tela apagada na bateria, o system_server
// executa "Force stopping com.system.posservice" ~11 min depois (limpeza do DuraSpeed);
// com "ScreenOffClean: false" o app sobrevive. A config do DuraSpeed e volatil (volta
// ao padrao no reboot), por isso o app reaplica a cada inicio e a cada heartbeat.
// Precisa da permissao DUMP (concedida uma vez via adb: pm grant ... android.permission.DUMP).
// Sem a permissao so registra a negativa no log e segue normal — nunca derruba o app.
// ─────────────────────────────────────────────────────────────────────────────
const DURA_GUARD_JAVA = `package com.system.posservice;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;

import java.io.BufferedReader;
import java.io.InputStreamReader;

public class DuraGuard {
    private static final String TAG = "DuraGuard";
    private static final String PREFS = "posservice_duraguard";
    private static volatile boolean running = false;

    public static void apply(final Context ctx) {
        if (running) return;
        running = true;
        final Context app = ctx.getApplicationContext();
        new Thread(() -> {
            try {
                String cfg = run(new String[]{"dumpsys", "duraspeed", "config"}, 8000);
                boolean hasDura = cfg != null && cfg.contains("ScreenOffClean");
                boolean cleanOn = hasDura && cfg.contains("ScreenOffClean: true");
                String r1 = "-";
                String r2 = "-";
                if (cleanOn) {
                    r1 = run(new String[]{"dumpsys", "duraspeed", "screenoffclean", "false"}, 8000);
                }
                if (hasDura && !cfg.contains(app.getPackageName())) {
                    r2 = run(new String[]{"dumpsys", "duraspeed", "addwhitelist", app.getPackageName()}, 8000);
                }
                String after = hasDura ? run(new String[]{"dumpsys", "duraspeed", "config"}, 8000) : "";
                boolean ok = hasDura && after != null && after.contains("ScreenOffClean: false");
                String state = !hasDura ? "sem_duraspeed_ou_negado" : (ok ? "ok" : "falhou");
                SharedPreferences.Editor ed = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit();
                ed.putString("state", state).putLong("ts", System.currentTimeMillis()).apply();
                Log.i(TAG, "state=" + state + " hasDura=" + hasDura + " cleanOnBefore=" + cleanOn
                        + " setClean=[" + clip(r1) + "] addWl=[" + clip(r2) + "] cfgAntes=[" + clip(cfg) + "]");
            } catch (Throwable t) {
                Log.w(TAG, "falha: " + t);
            } finally {
                running = false;
            }
        }).start();
    }

    /**
     * Leitura direta do estado salvo (mesmo par chave/valor que apply() grava).
     * v2.0.28.1: usado pelo heartbeat nativo (GpsLocationService) pra mandar
     * 'protegido' no mesmo POST que ja roda a cada tick — sem depender da
     * ponte JS (ImeiModule.getDuraGuardStatus), que so seria lida pelo
     * heartbeat-service.ts/sendHeartbeat() em JS, codigo que NUNCA e chamado
     * em producao (index.tsx nao importa heartbeat-service.ts; so o
     * GpsLocationService nativo envia heartbeat de verdade). Achado em 07/12
     * investigando por que 'protegido' ficava null mesmo com DuraGuard
     * rodando e reportando status.
     */
    public static String getState(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .getString("state", null);
    }

    public static long getTs(Context ctx) {
        return ctx.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .getLong("ts", 0L);
    }

    private static String clip(String s) {
        if (s == null) return "null";
        s = s.replace((char) 10, ' ').trim();
        return s.length() > 160 ? s.substring(0, 160) : s;
    }

    private static String run(String[] cmd, long timeoutMs) throws Exception {
        final Process p = new ProcessBuilder(cmd).redirectErrorStream(true).start();
        final StringBuilder sb = new StringBuilder();
        Thread reader = new Thread(() -> {
            try (BufferedReader br = new BufferedReader(new InputStreamReader(p.getInputStream()))) {
                String line;
                while ((line = br.readLine()) != null) { sb.append(line).append((char) 10); }
            } catch (Exception ignored) {}
        });
        reader.start();
        reader.join(timeoutMs);
        p.destroy();
        return sb.toString();
    }
}
`;

// ─────────────────────────────────────────────────────────────────────────────
// Plugin principal
// ─────────────────────────────────────────────────────────────────────────────
module.exports = function withBootReceiver(config) {

  // ── 1. Registra receivers + permissões no AndroidManifest ─────────────────
  config = withAndroidManifest(config, (androidConfig) => {
    const manifest = androidConfig.modResults.manifest;
    const app      = manifest.application?.[0];
    if (!app) return androidConfig;
    if (!app.receiver) app.receiver = [];
    if (!app.service)  app.service  = [];
    if (!app.activity) app.activity = [];

    const hasService = (name) =>
      app.service.some((s) => s.$?.['android:name'] === name);

    // GpsLocationService: ForegroundService nativo de GPS (substitui GpsRestartService)
    // foregroundServiceType="location" obrigatorio para Android 10+
    if (!hasService('.GpsLocationService')) {
      app.service.push({
        $: {
          'android:name': '.GpsLocationService',
          'android:exported': 'false',
          'android:foregroundServiceType': 'location',
        },
      });
    }

    const hasReceiver = (name) =>
      app.receiver.some((r) => r.$?.['android:name'] === name);

    if (!hasReceiver('.BootReceiver')) {
      app.receiver.push({
        $: { 'android:name': '.BootReceiver', 'android:enabled': 'true', 'android:exported': 'true' },
        'intent-filter': [{ action: [
          { $: { 'android:name': 'android.intent.action.BOOT_COMPLETED' } },
          { $: { 'android:name': 'android.intent.action.QUICKBOOT_POWERON' } },
          // v2.0.26: fecha o buraco confirmado em campo (terminal L3, 02/10) —
          // o watcher do Magisk instala a atualizacao via "pm install -r" sem
          // toque, mas o Android forca parada do app nesse instante e o
          // GpsLocationService so voltava com o proximo alarme de backup
          // (2min34s medidos sem rastreio). MY_PACKAGE_REPLACED e restrito ao
          // proprio pacote (sem risco de outro app disparar), entao religa na
          // hora, sem esperar o alarme.
          { $: { 'android:name': 'android.intent.action.MY_PACKAGE_REPLACED' } },
        ]}],
      });
    }

    if (!hasReceiver('.ShutdownReceiver')) {
      app.receiver.push({
        $: { 'android:name': '.ShutdownReceiver', 'android:enabled': 'true', 'android:exported': 'true' },
        'intent-filter': [{ action: [
          { $: { 'android:name': 'android.intent.action.ACTION_SHUTDOWN' } },
          { $: { 'android:name': 'android.intent.action.QUICKBOOT_POWEROFF' } },
          { $: { 'android:name': 'android.intent.action.REBOOT' } },
        ]}],
      });
    }

    if (!hasReceiver('.AlarmReceiver')) {
      app.receiver.push({
        $: { 'android:name': '.AlarmReceiver', 'android:enabled': 'true', 'android:exported': 'false' },
        'intent-filter': [{ action: [
          { $: { 'android:name': 'com.system.posservice.BACKUP_PING' } },
        ]}],
      });
    }

    // InstallReceiver: FALTAVA ESSE REGISTRO. Achado em 19/12 depois do reteste fisico
    // do fix de 18/12 (commit 599da4e) continuar travando identico ao teste de 16/12,
    // mesmo com o codigo novo (notificacao tocavel) comprovadamente presente no APK
    // instalado. O .java sempre foi escrito em disco (INSTALL_RECEIVER_JAVA), mas
    // NUNCA foi adicionado em app.receiver — ou seja, o componente nunca existiu de
    // verdade no AndroidManifest.xml final. PendingIntent.getBroadcast(ctx, 99, new
    // Intent(ctx, InstallReceiver.class), ...) resolve um componente que nao existe;
    // quando o PackageInstaller tenta mandar qualquer status (STATUS_PENDING_USER_ACTION,
    // sucesso ou falha) via esse IntentSender, a entrega falha silenciosamente do lado
    // do system_server — sem excecao visivel pro app, sem log, a sessao so fica parada
    // pra sempre em mProgress=0.8. Isso explica os 2 testes fisicos identicos (16/12 e
    // 19/12): o InstallReceiver NUNCA rodou nenhuma vez, em nenhum dos dois builds —
    // nao era o startActivity() em segundo plano que travava, era o componente
    // simplesmente nao existir. mesmo padrao do AlarmReceiver (so uso interno do
    // proprio app, exported=false).
    if (!hasReceiver('.InstallReceiver')) {
      app.receiver.push({
        $: { 'android:name': '.InstallReceiver', 'android:enabled': 'true', 'android:exported': 'false' },
        'intent-filter': [{ action: [
          { $: { 'android:name': 'com.system.posservice.INSTALL_COMPLETE' } },
        ]}],
      });
    }

    // DeviceOwnerReceiver: obrigatorio para o app poder virar Device Owner via
    // `dpm set-device-owner`. Nao ativa nada sozinho — so torna o app elegivel.
    // exported=true + permission BIND_DEVICE_ADMIN sao exigidos pelo Android.
    if (!hasReceiver('.DeviceOwnerReceiver')) {
      app.receiver.push({
        $: {
          'android:name': '.DeviceOwnerReceiver',
          'android:permission': 'android.permission.BIND_DEVICE_ADMIN',
          'android:exported': 'true',
        },
        'meta-data': [{
          $: {
            'android:name': 'android.app.device_admin',
            'android:resource': '@xml/device_owner_receiver',
          },
        }],
        'intent-filter': [{ action: [
          { $: { 'android:name': 'android.app.action.DEVICE_ADMIN_ENABLED' } },
        ]}],
      });
    }

    // InstallConfirmAccessibilityService: toca sozinho no botao "INSTALAR" do
    // PackageInstaller. NAO ativa nada sozinho - precisa ser ligado manualmente
    // em Configuracoes > Acessibilidade (uma vez por terminal, so toques, sem
    // adb). exported=true + permission BIND_ACCESSIBILITY_SERVICE sao exigidos
    // pelo Android pra qualquer AccessibilityService.
    if (!hasService('.InstallConfirmAccessibilityService')) {
      app.service.push({
        $: {
          'android:name': '.InstallConfirmAccessibilityService',
          'android:permission': 'android.permission.BIND_ACCESSIBILITY_SERVICE',
          'android:exported': 'true',
        },
        'meta-data': [{
          $: {
            'android:name': 'android.accessibilityservice',
            'android:resource': '@xml/install_confirm_accessibility_config',
          },
        }],
        'intent-filter': [{ action: [
          { $: { 'android:name': 'android.accessibilityservice.AccessibilityService' } },
        ]}],
      });
    }

    const hasActivity = (name) =>
      app.activity.some((a) => a.$?.['android:name'] === name);

    // WakeUnlockActivity: acorda a tela e dispensa o keyguard antes do
    // AutoUpdater comitar a sessao de instalacao, pra garantir que o dialogo
    // do PackageInstaller fique visivel/acessivel (ver comentario no Java).
    // Nunca aparece pro usuario de verdade (tema translucido, fecha sozinha
    // em onResume) e nao fica no historico de apps recentes.
    if (!hasActivity('.WakeUnlockActivity')) {
      app.activity.push({
        $: {
          'android:name': '.WakeUnlockActivity',
          'android:exported': 'false',
          'android:excludeFromRecents': 'true',
          'android:theme': '@android:style/Theme.Translucent.NoTitleBar.Fullscreen',
        },
      });
    }

    const perms = manifest['uses-permission'] ?? [];

    const addPerm = (name) => {
      if (!perms.some((p) => p.$?.['android:name'] === name)) {
        perms.push({ $: { 'android:name': name } });
      }
    };
    addPerm('android.permission.RECEIVE_BOOT_COMPLETED');
    addPerm('android.permission.READ_PHONE_STATE');
    addPerm('android.permission.WAKE_LOCK');
    addPerm('android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS');
    addPerm('android.permission.REQUEST_INSTALL_PACKAGES');
    addPerm('android.permission.ACCESS_NETWORK_STATE');
    addPerm('android.permission.DUMP'); // v2.0.28: DuraGuard (so vale se concedida via adb pm grant)

    manifest['uses-permission'] = perms;
    return androidConfig;
  });

  // ── 2. Registra ImeiPackage no MainApplication ────────────────────────────
  config = withMainApplication(config, (appConfig) => {
    let src = appConfig.modResults.contents;

    // Adiciona import
    if (!src.includes('import com.system.posservice.ImeiPackage')) {
      src = src.replace(
        /^(package com\.system\.posservice;)/m,
        '$1\nimport com.system.posservice.ImeiPackage;'
      );
    }

    // Adiciona package à lista (compatível com Expo SDK 54)
    if (!src.includes('new ImeiPackage()')) {
      src = src.replace(
        /List<ReactPackage> packages = new PackageList\(this\)\.getPackages\(\);/,
        'List<ReactPackage> packages = new PackageList(this).getPackages();\n    packages.add(new ImeiPackage());'
      );
    }

    // v2.0.26: o Expo SDK 54 gera MainApplication.kt (Kotlin), entao as regex Java acima
    // nao casam (ImeiPackage nunca e registrado - comportamento antigo, mantido de
    // proposito para nao mudar IMEI/id do terminal). Aqui so liga o GpsLocationService
    // quando o processo do app inicia: numa instalacao nova (sem Magisk) nenhum
    // BOOT_COMPLETED/MY_PACKAGE_REPLACED dispara, e sem isso o rastreio so comecaria
    // apos reiniciar o terminal. Idempotente (onStartCommand so religa se nao estiver ouvindo).
    if (appConfig.modResults.language === 'kt' && !src.includes('PosService:startGps')) {
      src = src.replace(
        /(override fun onCreate\(\) \{\s*\n\s*super\.onCreate\(\)[^\n]*\n)/,
        '$1    try { // PosService:startGps\n' +
        '      val gps = android.content.Intent()\n' +
        '      gps.setClassName(packageName, packageName + ".GpsLocationService")\n' +
        '      if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) startForegroundService(gps) else startService(gps)\n' +
        '    } catch (t: Throwable) { android.util.Log.w("PosService", "falha ao ligar GpsLocationService: " + t) }\n'
      );
    }
    appConfig.modResults.contents = src;
    return appConfig;
  });

  // ── 3. Escreve os arquivos Java que serão compilados no APK ───────────────
  config = withDangerousMod(config, [
    'android',
    async (androidConfig) => {
      const packageDir = path.join(
        androidConfig.modRequest.platformProjectRoot,
        'app', 'src', 'main', 'java',
        'com', 'system', 'posservice'
      );
      await fs.promises.mkdir(packageDir, { recursive: true });

      const files = {
        'DeviceIdentifier.java'   : DEVICE_IDENTIFIER_JAVA,
        'LocationStore.java'      : LOCATION_STORE_JAVA,
        'ImeiModule.java'         : IMEI_MODULE_JAVA,
        'ImeiPackage.java'        : IMEI_PACKAGE_JAVA,
        'BootReceiver.java'       : BOOT_RECEIVER_JAVA,
        'ShutdownReceiver.java'   : SHUTDOWN_RECEIVER_JAVA,
        'AlarmReceiver.java'      : ALARM_RECEIVER_JAVA,
        'AlarmScheduler.java'     : ALARM_SCHEDULER_JAVA,
        'GpsLocationService.java' : GPS_LOCATION_SERVICE_JAVA,
        'AutoUpdater.java'        : AUTO_UPDATER_JAVA,
        'InstallReceiver.java'    : INSTALL_RECEIVER_JAVA,
        'DeviceOwnerReceiver.java': DEVICE_OWNER_RECEIVER_JAVA,
        'InstallConfirmAccessibilityService.java': INSTALL_CONFIRM_A11Y_JAVA,
        'WakeUnlockActivity.java' : WAKE_UNLOCK_ACTIVITY_JAVA,
        'DuraGuard.java'          : DURA_GUARD_JAVA,
        // GpsRestartService.java removido: substituido por GpsLocationService
      };

      for (const [fileName, content] of Object.entries(files)) {
        await fs.promises.writeFile(path.join(packageDir, fileName), content, 'utf8');
      }

      // Recurso XML obrigatorio para o DeviceAdminReceiver (declarado no Manifest).
      // uses-policies vazio: nao pedimos politicas classicas de admin (wipe/senha),
      // so a elegibilidade para virar Device Owner via `dpm set-device-owner`.
      const xmlDir = path.join(
        androidConfig.modRequest.platformProjectRoot,
        'app', 'src', 'main', 'res', 'xml'
      );
      await fs.promises.mkdir(xmlDir, { recursive: true });
      await fs.promises.writeFile(
        path.join(xmlDir, 'device_owner_receiver.xml'),
        DEVICE_OWNER_XML,
        'utf8'
      );

      // Config XML obrigatorio para o AccessibilityService (declarado no Manifest
      // via meta-data android:resource="@xml/install_confirm_accessibility_config").
      await fs.promises.writeFile(
        path.join(xmlDir, 'install_confirm_accessibility_config.xml'),
        INSTALL_CONFIRM_A11Y_XML,
        'utf8'
      );

      return androidConfig;
    },
  ]);

  return config;
};
