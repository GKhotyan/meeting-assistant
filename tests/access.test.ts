import assert from 'node:assert/strict';
import test from 'node:test';
import { accessConfig } from '../src/server/access';

test('local defaults and Compose use loopback publication even with a wildcard container listener', () => {
  assert.equal(accessConfig({}).host, '127.0.0.1');
  for (const address of ['127.0.0.1', '127.0.0.2', '[::1]', '::1']) {
    const config = accessConfig({ HOST: '0.0.0.0', BIND_ADDRESS: address, ACCESS_MODE: 'local', APP_PASSWORD: '' });
    assert.equal(config.host, '0.0.0.0');
    assert.equal(config.password, '');
  }
  assert.equal(accessConfig({ APP_PASSWORD: ' optional ' }).password, ' optional ');
});

test('unknown modes and blank passwords fail closed', () => {
  for (const mode of ['', 'sever', 'SERVER', 'local ', 'private'])
    assert.throws(() => accessConfig({ ACCESS_MODE: mode, APP_PASSWORD: 'fixture' }), /ACCESS_MODE/);
  for (const password of [undefined, '', '  \t'])
    assert.throws(() => accessConfig({ ACCESS_MODE: 'server', APP_PASSWORD: password }), /APP_PASSWORD/);
  assert.throws(() => accessConfig({ APP_PASSWORD: '  ' }), /APP_PASSWORD/);
});

test('private and wildcard addresses require server mode for Compose and standalone Node', () => {
  for (const address of ['192.168.1.20', '0.0.0.0', '::', 'fd00::1']) {
    for (const env of [{ HOST: address }, { HOST: '0.0.0.0', BIND_ADDRESS: address }]) {
      assert.throws(() => accessConfig(env), /BIND_ADDRESS/);
      assert.throws(() => accessConfig({ ...env, ACCESS_MODE: 'server' }), /APP_PASSWORD/);
      assert.equal(accessConfig({ ...env, ACCESS_MODE: 'server', APP_PASSWORD: ' fixture ' }).password, ' fixture ');
    }
  }
  for (const address of ['', '127.example.org', '[bad]'])
    assert.throws(() => accessConfig({ BIND_ADDRESS: address }), /BIND_ADDRESS/);
});

test('HTTPS proxy requires server authentication even for a loopback upstream', () => {
  const env = { HOST: '0.0.0.0', BIND_ADDRESS: '127.0.0.1', PUBLIC_ORIGIN: 'https://meet.example.org:8443' };
  assert.throws(() => accessConfig(env), /PUBLIC_ORIGIN/);
  assert.throws(() => accessConfig({ ...env, ACCESS_MODE: 'server' }), /APP_PASSWORD/);
  const server = { ...env, ACCESS_MODE: 'server', APP_PASSWORD: 'fixture' };
  assert.equal(accessConfig(server).publicOrigin, env.PUBLIC_ORIGIN);
  for (const origin of ['invalid', 'ftp://example.org', 'https://user:secret@host', 'https://host/path', 'https://host?x', 'https://host#x'])
    assert.throws(() => accessConfig({ ...server, PUBLIC_ORIGIN: origin }), { message: /^PUBLIC_ORIGIN (?!.*secret)/ });
});
