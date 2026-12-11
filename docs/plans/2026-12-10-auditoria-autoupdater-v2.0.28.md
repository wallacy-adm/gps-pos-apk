# Auditoria v2.0.28-dev — AutoUpdater, identidade de device, DuraGuard
> Periodo: 08/12/2026 a 10/12/2026 | Branch: `v2.0.28-dev` (nao mergeada) | Status: **NAO LIBERADA**

## Por que esta auditoria existe

A branch `v2.0.28-dev` sera a primeira versao a ligar o sistema de atualizacao remota
(`AutoUpdater`) de verdade pra frota inteira — ate hoje o `latest.json` real fica congelado
(`version_code=1`) de proposito, entao nenhum terminal nunca recebeu um update automatico via
esse mecanismo. Regra explicita do Wallacy (08/12): **"so sai se tiver 100% pronta, qualquer
duvida aborta a liberacao da nova versao, achou que tem uma melhoria, aborta liberacao"**. Este
documento existe pra decidir, com evidencia e nao achismo, se esse criterio ja foi atingido.

**Resposta curta, no dia desta escrita (10/12)**: ainda nao. Todas as correcoes de CODIGO estao
prontas e verificadas (javac real + jest), mas falta a validacao FISICA de ponta a ponta do
`AutoUpdater` — bloqueada por falta de terminal de bancada disponivel (aparelho foi levado pra
reposicao em campo em 09/12). Ver "O que falta" no final.

---

## 1. Achados da auditoria do AutoUpdater (08/12)

Base: `docs/plans/2026-09-25-auditoria-completa.md` (auditoria anterior, 25/09-06/10) + leitura do
codigo atual de `plugins/with-boot-receiver.js` nesta sessao.

### Achado 1 — reinicio apos update silencioso (RESOLVIDO e validado com dado real)
Medo historico (campo, 02/10, terminal L3): apos instalacao silenciosa, o GPS nao voltava sozinho
por ~2min34s. Hoje `BootReceiver` trata `MY_PACKAGE_REPLACED`. **Confirmado com teste real** em
08/12 (instalacao via `adb install -r` no Sunmi V2 de bancada): `GpsLocationService` voltou em ~1s,
nao em minutos. Fechado.

### Achado 2 — corrida entre os dois caminhos de instalacao (CODIGO CORRIGIDO, nao validado fisicamente)
`AutoUpdater.checkAndUpdate()` disparava SEMPRE `stageForSilentInstall()` (watcher Magisk) E
`installApk()` (PackageInstaller com dialogo) juntos, pro mesmo apk. Nunca testado de ponta a ponta
com os dois caminhos juntos — so o watcher sozinho foi validado em 02/10 (apk colocado manualmente).

**Fix aplicado** (commit `9df7ebf`, 08/12): `isPrivilegedSystemApp()` (checa `FLAG_SYSTEM`) decide
UM caminho so — privilegiado (Magisk funcionou, app e priv-app de verdade) usa so o watcher
silencioso; sem isso, so o dialogo. Elimina a corrida por design, nao so por sorte de timing.

**Falta**: validar fisicamente que o caminho escolhido (qualquer um dos dois) realmente completa a
cadeia inteira (fetch → download → SHA-256 → escolha de caminho → instala → `MY_PACKAGE_REPLACED` ou
`InstallReceiver` → confirma sem duplicar device no Supabase).

### Achado 3 — UX do caminho sem root nunca implementada (CODIGO CORRIGIDO, nao validado fisicamente)
Desenhado em 26/09 (notificacao antes + depois), nunca escrito — `InstallReceiver` so logava.
Terminal sem root (ex.: CIE2020) teria o dialogo do Android aparecendo sozinho por cima da tela de
vendas, sem aviso ao funcionario.

**Fix aplicado** (commit `9df7ebf`): `InstallReceiver.notify()` cobre os 3 casos — sucesso
("Atualizacao concluida. Reinicie o terminal." — texto definido pelo Wallacy em 26/09), pendente
(abre o dialogo), falha (avisa que vai tentar de novo).

**Limite honesto que continua existindo mesmo com o fix**: o dialogo do Android pode ser confundido
com phishing por quem estiver no balcao, numa tela com nome disfarcado ("Servicos do Sistema quer
instalar uma atualizacao"). A notificacao ajuda mas nao resolve isso sozinha — e um risco
operacional aceito, nao tecnico.

**Falta**: validar fisicamente que a notificacao aparece e que o fluxo de toque funciona.

### Achado 4 — sem verificacao de integridade do download (CODIGO CORRIGIDO e validado em infra de teste)
`apkMatchesVersion()` so conferia o `versionCode` do manifesto — nao pegava um download truncado no
meio do arquivo (fora do cabecalho do manifesto).

**Fix aplicado** (commit `9df7ebf`): campo opcional `apk_sha256` no `latest.json`, conferido apos
download; descarta e tenta de novo se nao bater. Sem o campo, segue como antes (so aviso).

**Validado em infra de teste isolada** (09/12): release descartavel `test-ota-bench-20261208` com
`test-latest.json` contendo `apk_sha256`, baixado e conferido batendo exato
(`7726200b4106b61134040bc2220371a9a6bdbfe171259057ca5a25078a3f932c`). **Falta**: validar que o
`AutoUpdater` real, rodando no aparelho, de fato recusa um arquivo com hash errado (teste negativo),
e que aceita o fluxo completo com hash certo — ambos dependem do teste fisico pendente.

### Achado 5 — sem canario/rollback (estrutural, sem fix de codigo — decisao de risco)
`latest.json` e unico pra frota inteira — nao da pra testar o update de ponta a ponta (download real
+ instalacao) so no terminal de bancada sem expor o mesmo arquivo pros ~29 terminais reais ao mesmo
tempo (por isso a infra de teste usa uma URL separada, `otaTestUrl`, nunca o arquivo real). Tambem
nao existe rollback remoto — uma vez que um terminal atualiza, so da pra "consertar pra frente"
(publicar version_code mais novo com correcao) ou reflash fisico.

**Sem solucao de codigo simples**. Isso precisa ser uma decisao CONSCIENTE do Wallacy antes de
liberar a versao — nao um detalhe tecnico escondido. Registrar aqui: o risco existe e e aceito
implicitamente ao liberar, a menos que ele peca pra resolver antes (o que exigiria desenho novo,
ex.: version_code por grupo de terminais).

---

## 2. Achado adicional, fora do escopo original (09/12) — freeze de serial tinha efeito colateral

Fora do escopo do AutoUpdater, mas achado durante a auditoria de regressao do v2.0.28-dev: o freeze
de serial da v2.0.28.1 (commit `1ffaf7a`, fechou a duplicacao de device) tinha um efeito colateral
nao percebido: um aparelho NOVO (1o boot de verdade, permissao ainda nao concedida) congelava em
ANDROID_ID pra sempre, mesmo o IMEI real ficando disponivel segundos depois.

**Fix aplicado** (commit `32b03b0`): `DeviceIdentifier.getSerialWithGrace(ctx, maxWaitMs)` — espera
ate 8s (polling 500ms) pelo IMEI antes de aceitar ANDROID_ID como fallback definitivo. Aplicado
SOMENTE nos 2 call sites que ja rodam em thread de background no boot a frio (`BootReceiver`,
`GpsLocationService.sendBootHeartbeat()`) — `ShutdownReceiver`/`AlarmReceiver` continuam com o
`getSerial()` simples/instantaneo (rodam na main thread com orcamento de tempo curto de proposito;
ver CLAUDE.md pra detalhe de por que uma espera bloqueante ali seria perigosa).

Verificado com `javac` real contra stubs manuais da API Android: `DeviceIdentifier.java` e
`BootReceiver.java` compilam limpos, zero erro, mesmo call site ja usado e validado.

---

## 3. Checklist de regressao (09/12) — nada quebrado pelos fixes desta branch

Rodado contra os bugs historicos documentados no CLAUDE.md antigo e na memoria do projeto:

| Item | Status |
|---|---|
| `MIN_SEND_DIST_M=200f` (crise de dados moveis) | Intacto |
| `on_conflict=serial` nos upserts | Presente nos 6 pontos de upsert |
| `ShutdownReceiver` timeout 1.5s | Intacto (nao voltou pro antigo 4s/6s) |
| `MY_PACKAGE_REPLACED` no manifesto | Registrado |
| `LocationStore.getIfFresh()` (15min) | Centralizado, substitui a antiga regra de 3 lugares com age-check de 2min |
| `isImeiFormat()` | Codigo morto inofensivo, nao e mais chamado — nao e bug |

**Achado colateral (so documentacao)**: o CLAUDE.md antigo (parado em versionCode 29, 31/05)
descrevia arquitetura ja superada no proprio changelog dele (`gpsHasFired`/keepalive que parava no
1o fix, 3 checks soltos de `getLastKnownLocation()`). Reescrito em 10/12 pra refletir a arquitetura
real e atual (heartbeat permanente, `LocationStore` centralizado, `AutoUpdater`, `DuraGuard`).

---

## 4. DuraGuard (item separado, fechado 10/12)

`DuraGuard.apply()` roda em thread propria, com timeout de 8s por comando (`dumpsys duraspeed
config`), e so executa acao destrutiva (desligar `ScreenOffClean` + whitelist) se detectar o
servico DuraSpeed — senao grava `state="sem_duraspeed_ou_negado"` e sai, sem tentar nada.

**Conclusao: seguro pra frota inteira, sem restricao de modelo.** CIE2020, AR-SP5 e Sunmi V2 (nenhum
tem DuraSpeed/MediaTek) recebem so o no-op inofensivo — ja confirmado com dado real em campo no
Sunmi V2 (08/12: `state=sem_duraspeed_ou_negado hasDura=false`, sem crash). Nao precisa de root.

---

## 4.5. Revisao do diff completo `v2.0.28-dev` vs `main` (10/12)

`git diff main..v2.0.28-dev --stat`: 9 arquivos, 644 insercoes / 271 delecoes, em 7 commits — todos
ja detalhados nas secoes acima (DuraGuard, unificacao de identidade, protegido+freeze de serial,
endurecimento do AutoUpdater, serial grace, scrub do `app.json`). Nenhum arquivo ou mudanca fora do
que ja foi auditado.

**Um ponto verificado e confirmado inofensivo**: `package-lock.json` mostra a remocao de
`@supabase/supabase-js` e `readable-stream` da arvore de dependencias. Isso NAO e mudanca nova desta
branch — o `package.json` (declaracao real) ja estava sem essa dependencia desde o commit `3ad71a7`,
**ja mergeado em `main`**; o lockfile de `main` so ficou com entradas orfas (nunca foi regenerado
apos aquele commit). O `v2.0.28-dev` corrigiu isso de bandeja (rodando `npm install` pro bump de
`ts-jest` 29.4.10→29.4.15, dependencia de dev usada so pelos testes). Conferido: `package.json` de
`main` ja nao lista `@supabase/supabase-js`; so o `package-lock.json` tinha lixo. Sem risco.

**Suite de testes re-executada agora (10/12), nao so citada de memoria**: `npx jest` →
`4 passed, 4 total` suites, `20 passed, 20 total` testes, 0 falhas.

## 5. O que falta pra liberar a versao

1. **Validacao fisica de ponta a ponta do AutoUpdater** (achados 2, 3, 4 acima) — bloqueada desde
   09/12 por falta de terminal de bancada disponivel. Infra de teste isolada (release descartavel
   `test-ota-bench-20261208`, 2 APKs de teste, SHA-256 conferido) ja esta pronta e validada no lado
   servidor; so falta o passo de instalar no aparelho e observar o `AutoUpdater` rodando sozinho.
   Pausado (nao abortado) por escolha do Wallacy — esperar outro terminal de bancada ficar livre.
2. **Decisao consciente do Wallacy sobre achado 5** (sem canario/rollback) — aceitar o risco
   explicitamente antes de liberar, ou pedir desenho de mitigacao (fora do escopo desta branch).
3. Apos 1 e 2: revisao final do diff completo `v2.0.28-dev` vs `main` (tudo que vai pra frota, nao
   so os commits mais recentes) e confirmacao explicita do Wallacy de "100% pronto".

Nenhum item de codigo pendente alem disso nesta auditoria.
