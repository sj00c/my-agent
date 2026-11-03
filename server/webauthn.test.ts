import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { setImmediate as tick } from 'node:timers/promises';
import { Fido2Error, WebAuthnBroker, WebAuthnError, cborDecode, cborEncode, parseCeremony, rpIdFor } from './webauthn.js';
import type { DeviceInfo, Fido2Tools, WebAuthnOutcome, WebAuthnTarget } from './webauthn.js';
import type { WebAuthnStage } from '../shared/computer.js';

const sha = (value: string) => createHash('sha256').update(value).digest();
const challenge = Buffer.alloc(32, 7).toString('base64url');
const credentialId = Buffer.from('credential-on-key');
const device = { path: 'ioreg://4242', label: 'Test Key' };
const target = (contextId: number, callId = `00000000-0000-4000-8000-00000000000${contextId}`): WebAuthnTarget => ({ sessionId: 's1', pageId: 'p1', contextId, callId });
const assertionAuthData = (rpId: string, flags = 0x05) => Buffer.concat([sha(rpId), Buffer.from([flags, 0, 0, 0, 9])]);

class FakeTools implements Fido2Tools {
  deviceInfo: DeviceInfo = { fido2: true, pinSet: false, rk: true, credMgmt: true, pinRetries: 8 };
  pins: (string | undefined)[] = [];
  assertResult: (rpId: string) => Buffer = rpId => assertionAuthData(rpId);
  invalidPins = 0;
  async available() { return true; }
  async devices() { return [device]; }
  async info() { return this.deviceInfo; }
  async assert(_device: string, input: Parameters<Fido2Tools['assert']>[1]) {
    this.pins.push(input.pin);
    if (this.deviceInfo.pinSet && input.pin === undefined) throw new Fido2Error('FIDO_ERR_PIN_REQUIRED');
    if (this.invalidPins > 0) { this.invalidPins--; throw new Fido2Error('FIDO_ERR_PIN_INVALID'); }
    if (!input.credentialId.equals(credentialId)) throw new Fido2Error('FIDO_ERR_NO_CREDENTIALS');
    return { authData: this.assertResult(input.rpId), signature: Buffer.from('sig') };
  }
  async listResident() { return []; }
  async make(_device: string, input: Parameters<Fido2Tools['make']>[1]) {
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const cose = cborEncode(new Map<number, number | Buffer>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, 'base64url')], [-3, Buffer.from(jwk.y!, 'base64url')]]));
    const length = Buffer.alloc(2); length.writeUInt16BE(credentialId.length);
    const authData = Buffer.concat([sha(input.rpId), Buffer.from([0x45, 0, 0, 0, 1]), Buffer.alloc(16), length, credentialId, cose]);
    return { fmt: 'packed', authData, id: credentialId, signature: Buffer.from('attest') };
  }
}
function harness(tools = new FakeTools()) {
  const broker = new WebAuthnBroker(tools, () => {});
  const outcomes = new Map<number, WebAuthnOutcome[]>();
  const deliver = (contextId: number) => (outcome: WebAuthnOutcome) => { outcomes.set(contextId, [...(outcomes.get(contextId) ?? []), outcome]); };
  const stage = async (id: string, wanted: WebAuthnStage) => {
    for (let i = 0; i < 200; i++) { const view = broker.list().find(item => item.id === id); if (view?.stage === wanted) return view; await tick(); }
    throw new Error(`stage ${wanted} not reached`);
  };
  const settled = async (contextId: number) => { for (let i = 0; i < 200 && !outcomes.get(contextId); i++) await tick(); return outcomes.get(contextId)?.[0]; };
  return { broker, tools, outcomes, deliver, stage, settled };
}

test('RP ID must be the calling origin host or a dot-bounded parent domain', () => {
  assert.equal(rpIdFor('https://login.example.com', undefined), 'login.example.com');
  assert.equal(rpIdFor('https://login.example.com', 'example.com'), 'example.com');
  assert.equal(rpIdFor('http://localhost:3000', 'localhost'), 'localhost');
  for (const [origin, rpId] of [['https://login.example.com', 'evil.com'], ['https://notexample.com', 'example.com'], ['https://login.example.com', 'com'], ['https://10.0.0.1', '0.0.1'], ['https://a.example.com', 'example.com:443'], ['http://example.com', 'example.com']]) {
    assert.throws(() => rpIdFor(origin, rpId), (error: unknown) => error instanceof WebAuthnError && error.code === 'SecurityError', `${origin} -> ${rpId}`);
  }
});

test('ceremony parsing rejects platform passkeys and conditional UI instead of faking support', () => {
  assert.throws(() => parseCeremony('create', 'https://example.com', { challenge, user: { id: 'AQ', name: 'u' }, authenticatorSelection: { authenticatorAttachment: 'platform' } }), /플랫폼 패스키/);
  assert.throws(() => parseCeremony('get', 'https://example.com', { challenge, mediation: 'conditional' }), (error: unknown) => error instanceof WebAuthnError && error.code === 'NotSupportedError');
  assert.throws(() => parseCeremony('create', 'https://example.com', { challenge, user: { id: 'AQ', name: 'u' }, pubKeyCredParams: [{ type: 'public-key', alg: -999 }] }), (error: unknown) => error instanceof WebAuthnError && error.code === 'NotSupportedError');
});

test('an approved assertion is delivered once, only to the initiating call, with host-built client data', async () => {
  const { broker, deliver, outcomes, stage, settled } = harness();
  // A page-supplied "origin" field is ignored: the execution-context origin is authoritative.
  const id = broker.submit(target(1), 'get', 'https://login.example.com', { challenge, rpId: 'example.com', origin: 'https://evil.example', allowCredentials: [{ type: 'public-key', id: credentialId.toString('base64url') }] }, deliver(1))!;
  broker.submit(target(2), 'get', 'https://login.example.com', { challenge, allowCredentials: [{ type: 'public-key', id: credentialId.toString('base64url') }] }, deliver(2));
  const view = await stage(id, 'consent');
  assert.equal(view.origin, 'https://login.example.com');
  assert.equal(view.rpId, 'example.com');
  assert.ok(!JSON.stringify(broker.list()).includes(challenge), 'consent views never expose the challenge');
  await broker.respond(id, { action: 'approve', device: device.path });
  const outcome = await settled(1);
  assert.ok(outcome?.ok, JSON.stringify(outcome));
  const clientData = JSON.parse(Buffer.from(String(outcome.credential.clientDataJSON), 'base64url').toString());
  assert.deepEqual(clientData, { type: 'webauthn.get', challenge, origin: 'https://login.example.com', crossOrigin: false });
  assert.equal(outcome.credential.rawId, credentialId.toString('base64url'));
  assert.equal(outcomes.get(1)?.length, 1);
  assert.equal(outcomes.get(2), undefined, 'the other pending call received nothing');
  broker.cancel(item => item.contextId === 2);
  assert.equal((await settled(2))?.ok, false);
  assert.equal(outcomes.get(1)?.length, 1, 'cancelling another context never re-delivers');
});

test('authenticator data for a different RP is rejected, never reported as success', async () => {
  const tools = new FakeTools();
  tools.assertResult = () => assertionAuthData('evil.example');
  const { broker, deliver, stage, settled } = harness(tools);
  const id = broker.submit(target(1), 'get', 'https://example.com', { challenge, allowCredentials: [{ type: 'public-key', id: credentialId.toString('base64url') }] }, deliver(1))!;
  await stage(id, 'consent');
  await broker.respond(id, { action: 'approve', device: device.path });
  const outcome = await settled(1);
  assert.equal(outcome?.ok, false);
  assert.equal(!outcome.ok && outcome.error.name, 'NotAllowedError');
});

test('wrong PINs re-prompt with retries and the PIN never appears in consent views', async () => {
  const tools = new FakeTools();
  tools.deviceInfo = { ...tools.deviceInfo, pinSet: true, pinRetries: 7 };
  tools.invalidPins = 1;
  const { broker, deliver, stage, settled } = harness(tools);
  const id = broker.submit(target(1), 'get', 'https://example.com', { challenge, userVerification: 'required', allowCredentials: [{ type: 'public-key', id: credentialId.toString('base64url') }] }, deliver(1))!;
  await stage(id, 'consent');
  await broker.respond(id, { action: 'approve', device: device.path });
  await stage(id, 'pin');
  await broker.respond(id, { action: 'pin', pin: '000000' });
  const retry = await stage(id, 'pin');
  assert.equal(retry.pinInvalid, true);
  assert.equal(retry.pinRetries, 7);
  assert.ok(!JSON.stringify(broker.list()).includes('000000'));
  await assert.rejects(broker.respond(id, { action: 'select', index: 0 }), /상태가 바뀌었습니다/);
  await broker.respond(id, { action: 'pin', pin: '123456' });
  assert.equal((await settled(1))?.ok, true);
  assert.deepEqual(tools.pins, ['000000', '123456']);
});

test('the call site disappearing cancels the ceremony with AbortError', async () => {
  const { broker, deliver, stage, settled } = harness();
  const id = broker.submit(target(5), 'get', 'https://example.com', { challenge, allowCredentials: [{ type: 'public-key', id: credentialId.toString('base64url') }] }, deliver(5))!;
  await stage(id, 'consent');
  broker.cancel(item => item.pageId === 'p1' && item.contextId === 5);
  const outcome = await settled(5);
  assert.equal(!outcome?.ok && outcome?.error.name, 'AbortError');
  await assert.rejects(broker.respond(id, { action: 'approve', device: device.path }), /이미 끝났습니다/);
});

test('registration returns a verifiable attestation object bound to the requested RP', async () => {
  const { broker, deliver, stage, settled } = harness();
  const id = broker.submit(target(1), 'create', 'https://example.com', { challenge, rp: { name: 'Example' }, user: { id: 'AQID', name: 'alice', displayName: 'Alice' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }], attestation: 'direct' }, deliver(1))!;
  const view = await stage(id, 'consent');
  assert.equal(view.kind, 'create');
  assert.equal(view.userName, 'Alice');
  await broker.respond(id, { action: 'approve', device: device.path });
  const outcome = await settled(1);
  assert.ok(outcome?.ok, JSON.stringify(outcome));
  const attestation = cborDecode(Buffer.from(String(outcome.credential.attestationObject), 'base64url')).value as Map<string, unknown>;
  assert.equal(attestation.get('fmt'), 'packed');
  assert.ok(Buffer.isBuffer(attestation.get('authData')));
  assert.ok((attestation.get('authData') as Buffer).subarray(0, 32).equals(sha('example.com')));
  assert.ok(outcome.credential.publicKey, 'SPKI public key is derived from the COSE key');
  assert.equal(outcome.credential.publicKeyAlgorithm, -7);
});
