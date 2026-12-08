/**
 * ATENCAO (achado 07/12): nada neste arquivo roda em producao hoje.
 * index.tsx nunca importa heartbeat-service.ts — o heartbeat real (quem de
 * fato fala com o Supabase, a cada tick de GPS) e 100% nativo, em
 * GpsLocationService (plugins/with-boot-receiver.js). Esta funcao fica aqui
 * como peca pronta caso um dia se decida mandar heartbeat tambem pelo lado
 * JS (ex: em foreground, no boot), mas por enquanto e codigo morto: nao
 * chamar nenhuma decisao (ex: "protegido ja ta sendo mandado") achando que
 * este arquivo participa do fluxo real sem antes confirmar com grep se ele
 * tem algum import de verdade.
 */
import { NativeModules } from 'react-native';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config';
import { getDeviceId, getImeiOnly } from './device-id';

/**
 * Le o status gravado pelo DuraGuard (nativo) via ImeiModule.getDuraGuardStatus().
 * Nao lanca: se o modulo nao existir (ex: Expo Go) ou a leitura falhar, retorna null
 * e o heartbeat segue sem o campo 'protegido' (nao trava telemetria por isso).
 */
async function getDuraGuardStatus(): Promise<{ state: string | null; ts: number } | null> {
  try {
    const r = await NativeModules.ImeiModule?.getDuraGuardStatus?.();
    return r ?? null;
  } catch {
    return null;
  }
}

const HEADERS = {
  'apikey': SUPABASE_ANON_KEY,
  'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
  'Content-Type': 'application/json',
  // upsert: se já existe (mesmo serial), atualiza; retorna o registro completo
  'Prefer': 'resolution=merge-duplicates,return=representation',
};

/**
 * Faz upsert do device no Supabase via REST (sem supabase-js).
 * ?on_conflict=serial é obrigatório: informa ao PostgREST qual coluna
 * usar como chave de conflito (serial é UNIQUE mas não é PK).
 * Sem isso, o segundo heartbeat retorna 409 Conflict.
 *
 * Retorna o UUID interno do device, necessário para inserir locations.
 */
export async function sendHeartbeat(lat: number, lng: number): Promise<string | null> {
  const serial = await getDeviceId();
  const imei   = await getImeiOnly();   // null se READ_PHONE_STATE negado
  const dura   = await getDuraGuardStatus(); // null se modulo ausente ou nunca rodou

  const payload: Record<string, unknown> = {
    serial,
    status: 'online',
    last_seen_at: new Date().toISOString(),
    last_lat: lat,
    last_lng: lng,
  };
  if (imei) payload.imei = imei;
  if (dura && dura.state) {
    payload.protegido = dura.state === 'ok';
    payload.protegido_checado_em = new Date(dura.ts).toISOString();
  }

  const extraFields = ['imei', 'protegido', 'protegido_checado_em'] as const;

  async function attempt(body: Record<string, unknown>): Promise<Response> {
    return fetch(`${SUPABASE_URL}/rest/v1/devices?on_conflict=serial`, {
      method: 'POST',
      headers: HEADERS,
      body: JSON.stringify(body),
    });
  }

  let res = await attempt(payload);

  if (!res.ok) {
    const text = await res.text();
    // Fallback: se imei e/ou protegido/protegido_checado_em causaram erro
    // (colunas podem nao existir ainda no DB), tenta sem esses campos extras.
    const hasExtra = extraFields.some((f) => f in payload);
    if (hasExtra) {
      const stripped = { ...payload };
      for (const f of extraFields) delete stripped[f];
      res = await attempt(stripped);
      if (res.ok) {
        const rows = await res.json() as Array<{ id: string }>;
        return rows?.[0]?.id ?? null;
      }
      console.error('[Heartbeat] erro (fallback):', res.status, await res.text());
      return null;
    }
    console.error('[Heartbeat] erro:', res.status, text);
    return null;
  }

  // Supabase retorna array com o registro upsertado
  const rows = await res.json() as Array<{ id: string }>;
  return rows?.[0]?.id ?? null;
}
