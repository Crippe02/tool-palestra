import { authView } from './authGate';

test('sessione valida: app', () => {
  expect(authView({ session: true, rememberedUser: null, signedOut: false })).toBe('app');
});

test('offline con token scaduto ma già entrato su questo telefono: app', () => {
  expect(authView({ session: false, rememberedUser: 'u1', signedOut: false })).toBe('app');
  expect(authView({ session: undefined, rememberedUser: 'u1', signedOut: false })).toBe('app');
});

test('mai entrato: login', () => {
  expect(authView({ session: false, rememberedUser: null, signedOut: false })).toBe('login');
});

test('in attesa della sessione senza ricordo: caricamento', () => {
  expect(authView({ session: undefined, rememberedUser: null, signedOut: false })).toBe('loading');
});

test('uscito esplicitamente: login', () => {
  expect(authView({ session: false, rememberedUser: 'u1', signedOut: true })).toBe('login');
});

import { resolveOwner, snapshotLegacyHint, getLegacyHint, LEGACY_HINT_KEY } from './authGate';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

test('proprietario: la sessione vince; offline l\'ultimo utente; mai dopo un\'uscita; mai un id non UUID', () => {
  expect(resolveOwner({ sessionUserId: B, rememberedUser: A, signedOut: false })).toBe(B);
  expect(resolveOwner({ sessionUserId: null, rememberedUser: A, signedOut: false })).toBe(A);
  expect(resolveOwner({ sessionUserId: undefined, rememberedUser: A, signedOut: true })).toBeNull();
  expect(resolveOwner({ sessionUserId: null, rememberedUser: 'mario@example.com', signedOut: false })).toBeNull();
  expect(resolveOwner({ sessionUserId: 'non-uuid', rememberedUser: A, signedOut: false })).toBeNull();
});

describe('indizio sull\'ultimo utente della versione precedente', () => {
  const mem = new Map<string, string>();
  beforeEach(() => {
    mem.clear();
    vi.stubGlobal('localStorage', { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); }, removeItem: (k: string) => { mem.delete(k); } });
  });
  afterEach(() => vi.unstubAllGlobals());

  test('copiato una sola volta e non riscritto', () => {
    mem.set('tool-palestra:user', A);
    snapshotLegacyHint();
    expect(getLegacyHint()).toBe(A);
    mem.set('tool-palestra:user', B);
    mem.delete('tool-palestra:user');
    snapshotLegacyHint();
    expect(mem.get(LEGACY_HINT_KEY)).toBe(A);
  });

  test('senza utente ricordato vale none', () => {
    snapshotLegacyHint();
    expect(getLegacyHint()).toBe('none');
  });
});
