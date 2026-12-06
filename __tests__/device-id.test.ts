// 04/12/2026: device-id.ts importa 'react-native' e o AsyncStorage nativo direto.
// Sem mockar, o Jest tenta parsear o pacote real (sintaxe Flow/ESM) e quebra com
// "Cannot use import statement outside a module". Mock minimo, so com o que o
// codigo realmente usa (NativeModules.ImeiModule.{getStableSerial,getImei}, Platform.OS).
//
// 06/12/2026: getDeviceId() agora tenta getStableSerial() (ponte pro mesmo
// DeviceIdentifier.getSerial() nativo que BootReceiver/AlarmReceiver usam) ANTES
// do fallback antigo (getImei direto -> Android ID -> ID gerado). Cada teste abaixo
// usa jest.resetModules() + re-mock pra simular um cenário de NativeModules
// diferente, porque `cached` em device-id.ts é estado de módulo (só reseta
// recarregando o módulo do zero, igual um restart real do processo do app).

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn().mockResolvedValue(null),
    setItem: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('expo-application', () => ({ getAndroidId: () => 'TEST_ANDROID_ID_123' }));

describe('getDeviceId', () => {
  afterEach(() => {
    jest.resetModules();
    jest.dontMock('react-native');
  });

  it('retorna string não vazia', async () => {
    jest.doMock('react-native', () => ({
      NativeModules: { ImeiModule: { getStableSerial: async () => '861536051338425' } },
      Platform: { OS: 'android' },
    }));
    const { getDeviceId } = await import('../src/device-id');
    const id = await getDeviceId();
    expect(typeof id).toBe('string');
    expect(id.length).toBeGreaterThan(0);
  });

  it('retorna o mesmo ID em chamadas repetidas (cache em memória)', async () => {
    jest.doMock('react-native', () => ({
      NativeModules: { ImeiModule: { getStableSerial: async () => '861536051338425' } },
      Platform: { OS: 'android' },
    }));
    const { getDeviceId } = await import('../src/device-id');
    const id1 = await getDeviceId();
    const id2 = await getDeviceId();
    expect(id1).toBe(id2);
  });

  it('usa getStableSerial (ponte nativa) quando disponível, e NÃO cai pro getImei nem pro Android ID', async () => {
    const getImei = jest.fn(async () => '000000000000000'); // se isso for usado, é bug: prova que a ponte não teve prioridade
    jest.doMock('react-native', () => ({
      NativeModules: { ImeiModule: { getStableSerial: async () => '861536051338425', getImei } },
      Platform: { OS: 'android' },
    }));
    const { getDeviceId } = await import('../src/device-id');
    const id = await getDeviceId();
    expect(id).toBe('861536051338425');
    expect(getImei).not.toHaveBeenCalled();
  });

  it('cai pro getImei quando getStableSerial não existe (compatibilidade com módulo nativo de build antiga)', async () => {
    jest.doMock('react-native', () => ({
      NativeModules: { ImeiModule: { getImei: async () => '861536051603430' } }, // sem getStableSerial
      Platform: { OS: 'android' },
    }));
    const { getDeviceId } = await import('../src/device-id');
    const id = await getDeviceId();
    expect(id).toBe('861536051603430');
  });

  it('cai pro getImei quando getStableSerial existe mas retorna null (ex: DeviceIdentifier.getSerial() falhou)', async () => {
    jest.doMock('react-native', () => ({
      NativeModules: { ImeiModule: { getStableSerial: async () => null, getImei: async () => '861536051603430' } },
      Platform: { OS: 'android' },
    }));
    const { getDeviceId } = await import('../src/device-id');
    const id = await getDeviceId();
    expect(id).toBe('861536051603430');
  });

  it('cai pro Android ID quando NativeModules.ImeiModule não existe (ex: Expo Go)', async () => {
    jest.doMock('react-native', () => ({
      NativeModules: {},
      Platform: { OS: 'android' },
    }));
    const { getDeviceId } = await import('../src/device-id');
    const id = await getDeviceId();
    expect(id).toBe('TEST_ANDROID_ID_123');
  });
});
