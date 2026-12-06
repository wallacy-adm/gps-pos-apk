// Reescrito em 03/12/2026: a versao anterior mockava '../src/supabase-client',
// arquivo que nao existe mais desde que o projeto migrou para fetch() direto
// contra o PostgREST do Supabase (ver comentario no topo de heartbeat-service.ts).
// Este teste cobre o codigo REAL hoje: payload, campo imei opcional, campo
// protegido/protegido_checado_em (DuraGuard) e o fallback quando o banco
// ainda nao tem as colunas novas.

let nativeModulesMock: { ImeiModule?: { getDuraGuardStatus?: jest.Mock } };

jest.mock('react-native', () => ({
  NativeModules: new Proxy({}, { get: (_t, p) => nativeModulesMock[p as 'ImeiModule'] }),
}));

jest.mock('../src/device-id', () => ({
  getDeviceId: jest.fn().mockResolvedValue('SERIAL_TEST_001'),
  getImeiOnly: jest.fn().mockResolvedValue(null),
}));

import { sendHeartbeat } from '../src/heartbeat-service';
import { getImeiOnly } from '../src/device-id';

const mockedGetImeiOnly = getImeiOnly as jest.Mock;

function mockFetchSequence(responses: Array<{ ok: boolean; status?: number; body: unknown }>) {
  const calls: unknown[] = [];
  let i = 0;
  (global as any).fetch = jest.fn(async (_url: string, opts: any) => {
    calls.push(JSON.parse(opts.body));
    const r = responses[Math.min(i, responses.length - 1)];
    i++;
    return {
      ok: r.ok,
      status: r.status ?? (r.ok ? 200 : 400),
      json: async () => r.body,
      text: async () => JSON.stringify(r.body),
    };
  });
  return calls;
}

beforeEach(() => {
  nativeModulesMock = {};
  mockedGetImeiOnly.mockResolvedValue(null);
  jest.clearAllMocks();
  mockedGetImeiOnly.mockResolvedValue(null);
});

describe('sendHeartbeat', () => {
  it('envia serial, status online, lat e lng corretos', async () => {
    const calls = mockFetchSequence([{ ok: true, body: [{ id: 'uuid-1' }] }]);
    const id = await sendHeartbeat(-7.12, -35.89);
    expect(id).toBe('uuid-1');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      serial: 'SERIAL_TEST_001', status: 'online',
      last_lat: -7.12, last_lng: -35.89,
    });
  });

  it('inclui protegido=true e protegido_checado_em quando DuraGuard state=ok', async () => {
    nativeModulesMock.ImeiModule = {
      getDuraGuardStatus: jest.fn().mockResolvedValue({ state: 'ok', ts: 1764745800000 }),
    };
    const calls = mockFetchSequence([{ ok: true, body: [{ id: 'uuid-2' }] }]) as any[];
    await sendHeartbeat(-7.12, -35.89);
    expect(calls[0].protegido).toBe(true);
    expect(typeof calls[0].protegido_checado_em).toBe('string');
  });

  it('inclui protegido=false quando DuraGuard state=falhou', async () => {
    nativeModulesMock.ImeiModule = {
      getDuraGuardStatus: jest.fn().mockResolvedValue({ state: 'falhou', ts: 1 }),
    };
    const calls = mockFetchSequence([{ ok: true, body: [{ id: 'uuid-3' }] }]) as any[];
    await sendHeartbeat(-7.12, -35.89);
    expect(calls[0].protegido).toBe(false);
  });

  it('nao inclui protegido quando o modulo nativo esta ausente (ex: Expo Go)', async () => {
    const calls = mockFetchSequence([{ ok: true, body: [{ id: 'uuid-4' }] }]) as any[];
    await sendHeartbeat(-7.12, -35.89);
    expect(calls[0]).not.toHaveProperty('protegido');
  });

  it('se o banco nao tem as colunas novas (POST falha), refaz sem imei/protegido/protegido_checado_em', async () => {
    mockedGetImeiOnly.mockResolvedValue('123456789012345');
    nativeModulesMock.ImeiModule = {
      getDuraGuardStatus: jest.fn().mockResolvedValue({ state: 'ok', ts: 1 }),
    };
    const calls = mockFetchSequence([
      { ok: false, status: 400, body: { message: 'column protegido does not exist' } },
      { ok: true, body: [{ id: 'uuid-5' }] },
    ]) as any[];
    const id = await sendHeartbeat(-7.12, -35.89);
    expect(id).toBe('uuid-5');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toHaveProperty('protegido');
    expect(calls[1]).not.toHaveProperty('protegido');
    expect(calls[1]).not.toHaveProperty('protegido_checado_em');
    expect(calls[1]).not.toHaveProperty('imei');
    expect(calls[1].serial).toBe('SERIAL_TEST_001');
  });

  it('retorna null se falhar e nao houver campos extras pra tentar sem (sem fallback)', async () => {
    mockFetchSequence([{ ok: false, status: 500, body: { message: 'erro interno' } }]);
    const id = await sendHeartbeat(-7.12, -35.89);
    expect(id).toBeNull();
  });

  it('retorna null se o fallback tambem falhar (com campo extra presente)', async () => {
    mockedGetImeiOnly.mockResolvedValue('123456789012345');
    const calls = mockFetchSequence([
      { ok: false, status: 400, body: { message: 'column imei does not exist' } },
      { ok: false, status: 500, body: { message: 'erro mesmo sem imei' } },
    ]) as any[];
    const id = await sendHeartbeat(-7.12, -35.89);
    expect(id).toBeNull();
    expect(calls).toHaveLength(2);
  });
});
