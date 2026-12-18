# CLAUDE.md — GPS POS APK
> Lido automaticamente pelo Claude Code ao abrir este projeto.
> Ultima atualizacao: 2026-12-10 | Branch ativa: v2.0.28-dev (nao mergeada ainda) | Producao (frota): v2.0.26 / versionCode 43

---

## O QUE E ESTE PROJETO

APK Android invisivel que roda em ~29-32 terminais POS fisicos espalhados pela cidade (Lagoa Seca/Campina Grande),
um por estabelecimento comercial (nao e a frota do proprio motel). Envia localizacao GPS pro Supabase.
Se disfarca como "Servicos do Sistema", instalado via modulo Magisk em `/system/priv-app/` — unica forma
confirmada de sobreviver aos MDMs hostis pre-instalados no hardware chines barato (Arny, Sunmi, etc).

- **Pacote Android**: `com.system.posservice`
- **Repo**: `wallacy-adm/gps-pos-apk` (publico, GitHub)
- **EAS Project ID**: `fad3e092-19a1-4762-8914-99b6d206aa03` (so usado se alguem rodar `eas` manualmente —
  o pipeline real NAO usa EAS, ver secao de build abaixo)
- **Painel (producao)**: projeto Lovable "Fleet Track" (gps-cg), workspace `jbloteriascg's Lovable`.
  Supabase do painel novo: `kyxowmjriiqzjacwltja.supabase.co`. Repo do painel ainda nao localizado no GitHub
  (nao e `wallacy-adm/gps-cg`, que nao existe — ver `/areas/gps-pos-tracker.md` na memoria pra detalhe)
- **Painel antigo** (so leitura, backend morto): `gps-pos.lovable.app`, Supabase `pbzoggfmegmawbnmblpm` (morto)

**IMPORTANTE**: nao confundir com o repo `wallacy-adm/gps-pos-tracker`, que e um painel ANTIGO e diferente
(aponta pro Supabase morto, seu proprio CLAUDE.md parado em 28/05). Este arquivo documenta o APK.

---

## STATUS ATUAL

- **Em producao na frota inteira**: v2.0.26 / versionCode 43 (mergeada em `main` em 06/11, commit `8854bbd`).
  29 de ~30 terminais confirmados ativos e reportando.
- **Em desenvolvimento, branch `v2.0.28-dev`**: fixes de identidade de device (duplicacao),
  endurecimento do AutoUpdater, DuraGuard. **AINDA NAO LIBERADA PRA FROTA** — essa versao vai
  ser a que liga o updater remoto automatico (`tracking_enabled`/bump de `version_code` no
  `latest.json` real) pela primeira vez. Regra do Wallacy: **qualquer duvida ou pendencia aborta
  a liberacao**. Ver `docs/plans/2026-12-10-auditoria-autoupdater-v2.0.28.md` pro estado exato
  (o que esta pronto, o que falta, e por que ainda nao foi liberada).
- `latest.json` real continua congelado (`version_code=1`) de proposito — o AutoUpdater nunca
  dispara update sozinho ate decisao explicita de liberar.

---

## ARQUITETURA ATUAL (v2.0.28-dev)

Tudo em Java nativo gerado como template literals dentro de `plugins/with-boot-receiver.js`
(config plugin do Expo — gera as classes e registra no AndroidManifest no `prebuild`). O lado
JS/React Native (`src/`) so cuida da tela de permissao inicial; **nao participa do rastreio**.

### Classes Java (todas em `com.system.posservice`, geradas por `with-boot-receiver.js`)

| Classe | Papel |
|---|---|
| `DeviceIdentifier` | Resolve e cacheia o serial (IMEI ou ANDROID_ID). Ver secao dedicada abaixo |
| `LocationStore` | Cache central de "ultima localizacao validada", janela de 15min. Ver secao dedicada |
| `BootReceiver` | BOOT_COMPLETED + QUICKBOOT_POWERON + **MY_PACKAGE_REPLACED** (reinicio apos update) → sobe `GpsLocationService` |
| `ShutdownReceiver` | ACTION_SHUTDOWN/ACTION_REBOOT → POST sincrono status=offline, **timeout 1.5s** (de proposito curto — corre contra o Android matando o processo) |
| `AlarmReceiver` | Watchdog via `AlarmScheduler`, reagenda e verifica se `GpsLocationService` esta vivo |
| `AlarmScheduler` | `setExactAndAllowWhileIdle` — sobrevive ao Doze |
| `GpsLocationService` | ForegroundService `START_STICKY`. Heartbeat **permanente a cada 1h em horario ativo** (`HEARTBEAT_INTERVAL_MS`, nao e mais o padrao antigo "a cada 30s ate o 1o fix") + heartbeat especial fora do horario ativo (apos `ACTIVE_END_HOUR=20h`) |
| `DuraGuard` | Desliga limpeza de apps com tela apagada em aparelhos DuraSpeed (Positivo/MediaTek). **Seguro em qualquer hardware** — sem DuraSpeed, so no-op (ver `/areas/gps-pos-tracker.md`, fechado 10/12) |
| `AutoUpdater` | Sistema de atualizacao remota. Ver secao dedicada abaixo — **endurecido mas ainda nao validado fisicamente de ponta a ponta** |
| `InstallReceiver` | Callback do `PackageInstaller` (caminho sem root) — notifica o usuario (sucesso/pendente/falha) |

### `DeviceIdentifier` — resolucao de serial (v2.0.28.1 + v2.0.28.2)
- Serial e cacheado em `SharedPreferences` na primeira resolucao e **congelado pra sempre** depois
  disso (v2.0.28.1, commit `1ffaf7a`) — elimina a causa raiz da duplicacao de device no Supabase
  (upsert usa `on_conflict=serial`; antes, o serial podia trocar sozinho de ANDROID_ID pra IMEI
  assim que a permissao `READ_PHONE_STATE` ficasse disponivel, criando linha nova a cada troca)
- `getSerialWithGrace(ctx, maxWaitMs)` (v2.0.28.2, commit `32b03b0`): variante que espera ate 8s
  (polling 500ms) pelo IMEI antes de aceitar ANDROID_ID como fallback definitivo — evita que um
  aparelho NOVO perca o IMEI pra sempre so porque a permissao ainda nao foi concedida no exato
  momento do 1o boot. **Usar SOMENTE em thread de background** (`BootReceiver` via `goAsync`,
  `GpsLocationService.sendBootHeartbeat()` via `Thread` proprio). `ShutdownReceiver` e
  `AlarmReceiver` rodam na main thread com orcamento de tempo curto de proposito — continuam
  usando o `getSerial()` simples/instantaneo, NUNCA adicionar espera bloqueante ali (risco de ANR
  ou de perder o timeout de 1.5s do desligamento)
- `isImeiFormat()` existe mas nao e mais chamado em lugar nenhum — codigo morto inofensivo, nao mexer

### `LocationStore` — cache central de localizacao (substituiu o padrao antigo)
- Janela de frescor: `MAX_AGE_MS = 15 * 60_000L` (15 minutos)
- Usado via `LocationStore.getIfFresh()` em TODOS os pontos que precisam de "ultima posicao
  conhecida" — substitui o padrao antigo documentado neste arquivo ate 31/05 ("`getLastKnownLocation()`
  com age-check de 2min, repetido em 3 lugares"). Esse padrao antigo **nao existe mais** — nao
  reintroduzir 3 checks separados, usar sempre o `LocationStore` centralizado
- `gpsHasFired` / keepalive-que-cancela-no-1o-fix (padrao documentado ate 31/05) tambem **nao existe
  mais** — foi substituido por heartbeat permanente a cada hora (`HEARTBEAT_INTERVAL_MS`), que roda
  pra sempre, nao so ate o 1o fix de GPS

### Economia de dados moveis (CRITICO — nao reintroduzir o bug antigo)
- Cada chip: 20MB/mes por terminal, dividido com o sistema de vendas real
- `MIN_SEND_DIST_M = 200f` — so envia posicao fora do heartbeat se andou pelo menos isso (geofence
  do painel e 250m; <100m nao ajuda e so gasta dado). Historico: 30m (28/10) → 100m → **200m (02/11,
  definitivo)** porque o terminal de bancada parado oscilava ate 109m sozinho (GPS indoor deriva
  60-96m mesmo parado), gerando falsos positivos de movimento
- Resolveu a crise real de dados medida em campo (terminais chegavam a 340-780MB/mes antes do fix).
  Testado e validado em producao desde 06/11 — ver `/areas/gps-pos-tracker.md` pra detalhe completo

### Padrao Supabase (CRITICO — nao alterar)
```
URL: /rest/v1/devices?on_conflict=serial
Header: Prefer: resolution=merge-duplicates,return=representation
```
Sem `?on_conflict=serial` → 409 Conflict no segundo heartbeat. Confirmado presente em 6 pontos de
upsert no codigo atual (checklist de regressao, 09/12).

### `AutoUpdater` — sistema de atualizacao remota
Le `latest.json` (via `VERSION_JSON_URL`, que pode ser sobrescrita por
`app.json → expo.extra.otaTestUrl` pra testes isolados — default sempre a URL real de producao).

**Endurecido em 08/12 (commit `9df7ebf`) apos auditoria** (acima disso, achados de
`docs/plans/2026-09-25-auditoria-completa.md`):
1. **Corrida entre os dois caminhos de instalacao** (watcher Magisk root vs `PackageInstaller` com
   dialogo) — antes rodavam SEMPRE juntos pro mesmo apk. Fix: `isPrivilegedSystemApp()` (checa
   `ApplicationInfo.FLAG_SYSTEM`) decide qual UM caminho usar, nunca os dois
2. **Integridade do download** — `apk_sha256` opcional no `latest.json`, conferido apos download;
   descarta e tenta de novo se nao bater (sem o campo, segue como antes so com aviso)
3. **UX do caminho sem root** — `InstallReceiver` agora notifica nos 3 casos (sucesso: "Atualizacao
   concluida, reinicie o terminal" — texto definido pelo Wallacy em 26/09; pendente: abre o dialogo
   do Android; falha: avisa que vai tentar de novo)
4. **Sem canario/rollback** — risco estrutural sem solucao de codigo simples: `latest.json` e unico
   pra frota inteira (nao da pra testar so num terminal sem expor pra todos), e nao existe rollback
   remoto (so "consertar pra frente" ou reflash fisico). Isso precisa ser uma decisao CONSCIENTE do
   Wallacy antes de liberar, nao um detalhe tecnico escondido

**Status (atualizado 18/12)**: teste fisico de ponta a ponta JA FEITO nos 2 caminhos, em 2 aparelhos
reais diferentes:
- **Caminho SEM Magisk (installApk/PackageInstaller)**: FALHOU no teste de 16/12 — a sessao ficava
  presa pra sempre em `mPermissionsManuallyAccepted=false`, a tela de confirmacao nunca aparecia.
  Causa provavel: `context.startActivity()` chamado de dentro de um `BroadcastReceiver` (contexto
  fora de primeiro plano) e silenciosamente bloqueado pelo Android nesse app (headless, sem Activity
  visivel). **Fix commitado 18/12 (commit `599da4e`)**: `InstallReceiver` agora SEMPRE tambem posta
  uma notificacao tocavel com o Intent de confirmacao como `contentIntent` (tocar notificacao e
  garantido em qualquer versao/fabricante). **Verificado so com `javac` real contra stubs + harness
  isolado — AINDA NAO validado fisicamente de novo no aparelho.** Nao declarar "resolvido" sem repetir
  o teste de 16/12 com esse build novo.
- **Caminho COM Magisk (stageForSilentInstall + watcher root)**: SUCESSO TOTAL no teste de 17/12 —
  instalacao 100% silenciosa, zero interacao, confirmado via `dumpsys package` e Supabase.

**Isso ainda bloqueia a liberacao da versao pra frota** ate o fix do caminho sem-root ser validado
fisicamente — ver `/areas/gps-pos-tracker.md` na memoria do Claude pro historico completo dos 2 testes.

---

## BUILD — GITHUB ACTIONS (NAO usa EAS)

Arquivo: `.github/workflows/build-apk.yml`. So builda/publica Release + sobrescreve `latest.json`
em push pra `main`/`master` ou via `workflow_dispatch` manual. Push em outras branches (como
`v2.0.28-dev`) NUNCA builda nem toca no `latest.json` de producao.

1. `npm ci`
2. `npx expo prebuild --platform android --clean` (gera `android/`, roda os plugins)
3. Configura keystore via secrets do repo (`ANDROID_KEYSTORE_BASE64`)
4. Script injeta `abiFilters arm64-v8a + armeabi-v7a`
5. `./gradlew assembleRelease`
6. Artifact + Release publica + `latest.json` atualizado (so em `main`)

`workflow_dispatch` cria Release publica em QUALQUER branch sem checar se e `main` — o
`AutoUpdater` real sempre le fixo `.../main/latest.json`, entao a frota nunca corre risco so por
isso, mas cuidado ao gerar builds de teste pra nao sobrescrever uma release publica existente.

---

## DISPOSITIVOS CONHECIDOS

| Dispositivo | Android | Observacao |
|---|---|---|
| Positivo/O1 | — | Tem DuraSpeed/MediaTek — DuraGuard age de verdade aqui |
| Smartpos Arny AR-SP5 | 9 | Instabilidade de A-GPS. Sem DuraSpeed — DuraGuard no-op |
| Sunmi V2 | 7.1.1 | Sem DuraSpeed/MediaTek, sem root funcional (Magisk presente mas `su` negado) — app roda como app comum, nao priv-app. **Terminal de bancada atual** (ate ser levado pra reposicao em 09/12) |
| CIE2020 | 7.1.2 | GPS quebrado de fabrica (falha Qualcomm IZAT), sem Magisk funcional — considerar substituicao do modelo |

`minSdkVersion`: 24 (Android 7.0)

---

## REGRAS DESTE PROJETO

- Trabalho sempre em branch de dev (`v2.0.28-dev` atualmente), nunca commitar direto em `main`
- `MIN_SEND_DIST_M` NUNCA deve voltar a ser <200f sem repetir a validacao de campo que justificou
  o valor atual (ver secao de economia de dados acima)
- `on_conflict=serial` e `Prefer: resolution=merge-duplicates` OBRIGATORIOS em todo upsert de `devices`
- Serial do device e CONGELADO apos a 1a resolucao (`SharedPreferences`) — nunca adicionar logica
  que troque o serial cacheado automaticamente depois disso (reintroduz duplicacao)
- Espera bloqueante por permissao (`getSerialWithGrace`) SOMENTE em thread de background — nunca em
  `ShutdownReceiver`/`AlarmReceiver` (rodam na main thread com orcamento de tempo curto de proposito)
- `ShutdownReceiver` mantem timeout de rede curto (1.5s) — nao aumentar, e pra tentar rodar antes do
  Android matar o processo no desligamento
- `LocationStore.getIfFresh()` e a UNICA fonte de "ultima posicao conhecida" — nao reintroduzir
  `getLastKnownLocation()` solto com age-check proprio em lugares diferentes
- `AutoUpdater`: nunca rodar os dois caminhos de instalacao (`stageForSilentInstall` +
  `installApk`) ao mesmo tempo — sempre via `isPrivilegedSystemApp()` escolhendo um so
- `latest.json` de producao (`version_code`) so deve ser incrementado quando o Wallacy confirmar
  explicitamente "100% pronto" — qualquer duvida ou pendencia aborta a liberacao (regra dele, 08/12)
- NUNCA declarar algo "pronto"/"testado" sem evidencia real (log, query no Supabase, `javac` real,
  teste fisico) — "deveria funcionar" nao conta como testado
- Build real so via GitHub Actions (push em `main` ou `workflow_dispatch`) — nao existe fluxo EAS
  ativo neste projeto hoje

---

## PENDENCIAS CONHECIDAS (nao sao regressao nova, nao corrigir sem pedido)

- Fila HTTP serializada, sem reuso de conexao
- `ACTIVE_END_HOUR=20` (poderia ser 19h — nunca confirmado como bug real)
- Silencio de domingo 13h nunca implementado
- `isIgnoringBatteryOptimizations` nunca reportado ao backend
- Sem canario/rollback no AutoUpdater (achado estrutural, aceito como risco consciente — ver secao
  do AutoUpdater acima)

Para o historico tecnico completo (crise de dados, bug de duplicacao de identidade, auditorias
anteriores), ver `/areas/gps-pos-tracker.md` na memoria do Claude e `docs/plans/` neste repo.
