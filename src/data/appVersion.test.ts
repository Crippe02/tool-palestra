import { compareVersions, fetchMinVersion, isOutdated, APP_VERSION } from './appVersion';
import { FakeSupabase } from './fakeSupabase';

test('confronto di versioni', () => {
  expect(compareVersions('0.2.0', '0.2.0')).toBe(0);
  expect(compareVersions('0.2.0', '0.10.0')).toBe(-1);
  expect(compareVersions('1.0', '0.9.9')).toBe(1);
  expect(compareVersions('1', '1.0.0')).toBe(0);
});

test('versione della build letta da package.json', () => {
  expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
});

test('isOutdated: senza minimo o con minimo non superiore, non blocca', () => {
  expect(isOutdated(null, '0.2.0')).toBe(false);
  expect(isOutdated('0.1.0', '0.2.0')).toBe(false);
  expect(isOutdated('0.2.0', '0.2.0')).toBe(false);
  expect(isOutdated('0.3.0', '0.2.0')).toBe(true);
});

test('fetchMinVersion: tabella assente, valore non valido o errore → null (l\'app si apre)', async () => {
  const fs = new FakeSupabase();
  expect(await fetchMinVersion(fs.client())).toBeNull();
  fs.tables.set('app_config', [{ key: 'min_client_version', value: 'drop table' }]);
  expect(await fetchMinVersion(fs.client())).toBeNull();
  fs.tables.set('app_config', [{ key: 'min_client_version', value: '0.3.0' }]);
  expect(await fetchMinVersion(fs.client())).toBe('0.3.0');
  fs.beforeRequest = () => { throw new Error('rete'); };
  expect(await fetchMinVersion(fs.client())).toBeNull();
});
