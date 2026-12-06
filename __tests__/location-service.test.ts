// 04/12/2026: location-service.ts importa 'react-native' direto (NativeModules,
// PermissionsAndroid, Platform). Sem mockar, o Jest tenta parsear o pacote real
// (sintaxe Flow/ESM) e quebra com "Cannot use import statement outside a module".
jest.mock('react-native', () => ({
  NativeModules: {},
  PermissionsAndroid: {
    check: jest.fn().mockResolvedValue(true),
    request: jest.fn().mockResolvedValue('granted'),
    PERMISSIONS: { READ_PHONE_STATE: 'android.permission.READ_PHONE_STATE' },
  },
  Platform: { OS: 'android' },
}));

jest.mock('expo-location', () => ({
  getForegroundPermissionsAsync: jest.fn().mockResolvedValue({ status: 'granted' }),
  getBackgroundPermissionsAsync: jest.fn().mockResolvedValue({ status: 'granted' }),
  requestForegroundPermissionsAsync: jest.fn().mockResolvedValue({ status: 'granted' }),
  requestBackgroundPermissionsAsync: jest.fn().mockResolvedValue({ status: 'granted' }),
  hasServicesEnabledAsync: jest.fn().mockResolvedValue(true),
  Accuracy: { High: 5, Balanced: 3 },
}));

import { requestPermissions, locationProviderFromGpsEnabled } from '../src/location-service';

describe('location-service', () => {
  it('requestPermissions retorna true quando ambas as permissões são concedidas', async () => {
    expect(await requestPermissions()).toBe(true);
  });

  it('requestPermissions retorna false quando foreground é negado', async () => {
    // requestPermissions verifica com get* (sem diálogo) antes de chamar request*.
    // Pra simular negação precisa mockar as DUAS: get* negado -> cai no request*,
    // que também precisa retornar negado pra refletir o usuário recusando de fato.
    const ExpoLocation = require('expo-location');
    ExpoLocation.getForegroundPermissionsAsync.mockResolvedValueOnce({ status: 'denied' });
    ExpoLocation.requestForegroundPermissionsAsync.mockResolvedValueOnce({ status: 'denied' });
    expect(await requestPermissions()).toBe(false);
  });

  it('provider é gps quando GPS ligado', () => {
    expect(locationProviderFromGpsEnabled(true)).toBe('gps');
  });

  it('provider é network quando GPS desligado', () => {
    expect(locationProviderFromGpsEnabled(false)).toBe('network');
  });
});
