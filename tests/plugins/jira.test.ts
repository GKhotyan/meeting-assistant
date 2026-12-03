import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { jiraClient, parseConnection } from '../../src/plugins/jira/client';
import { jiraConnection } from '../../src/infrastructure/settings/jira';
import { CredentialStore } from '../../src/infrastructure/security/credential-store';

const config = { baseUrl: 'https://team.atlassian.net', email: 'user@example.com', apiToken: 'example-token' };

test('Jira accepts only site origins and never reuses a saved token for a different account', () => {
    for (const baseUrl of [
        'http://team.atlassian.net', 'https://team.atlassian.net.evil.example', 'https://team.atlassian.net@127.0.0.1',
        'https://sub.team.atlassian.net', 'https://team.atlassian.net/admin', 'https://team.atlassian.net?url=evil',
    ]) {
        assert.equal(parseConnection({ ...config, baseUrl }), undefined);
    }
    assert.deepEqual(parseConnection({ ...config, baseUrl: 'https://TEAM.atlassian.net/', apiToken: '' }, config), config);
    assert.equal(parseConnection({ ...config, email: 'other@example.com', apiToken: '' }, config), undefined);
    assert.equal(parseConnection({ ...config, baseUrl: 'https://other.atlassian.net', apiToken: '' }, config), undefined);
});

test('Jira reads reject redirects and redact echoed credentials before limiting display text', async () => {
    let calls = 0;
    const transport: typeof fetch = async (_, options) => {
        calls++;
        assert.equal(options?.redirect, 'error');
        const auth = new Headers(options.headers).get('authorization')!;
        assert.equal(auth, 'Basic ' + Buffer.from(config.email + ':' + config.apiToken).toString('base64'));
        return calls === 1 ? Response.redirect('https://unrelated.example') : Response.json({
            key: 'ABC-2',
            fields: {
                summary: 'a'.repeat(995) + config.apiToken,
                status: { name: config.apiToken },
                description: { type: 'doc', content: [{ type: 'text', text: 'a'.repeat(3995) + auth.slice(6) }] },
            },
        });
    };
    const client = jiraClient(transport, config, new AbortController().signal);
    assert.equal((await client.check()).valid, false);
    const issue = await client.issue('ABC-1');
    assert.equal(calls, 2);
    assert.equal(issue?.status, '[redacted]');
    assert.equal(issue?.url, config.baseUrl + '/browse/ABC-2');
    assert.equal(issue?.summary, 'a'.repeat(995) + '[reda');
    assert.equal(issue?.description, 'a'.repeat(3995) + '[reda');
});

test('Jira credentials preserve other namespaces and fail closed on damaged storage', t => {
    const root = mkdtempSync(join(tmpdir(), 'ma-jira-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const store = new CredentialStore(root);
    const other = { deepgram: 'anonymous-fixture', pluginSecrets: { other: { token: 'another-fixture' } } };
    store.write(other);
    jiraConnection(root).save(config);
    assert.deepEqual(jiraConnection(root).get(), config);
    assert.deepEqual(store.read(), {
        ...other, pluginSecrets: { ...other.pluginSecrets, jira: config },
    });
    const file = join(root, 'settings/api-keys.json');
    assert.doesNotMatch(readFileSync(file, 'utf8'), /example-token/);
    writeFileSync(file, 'damaged');
    assert.throws(() => jiraConnection(root).save(config), /Cannot decrypt credentials/);
    assert.equal(readFileSync(file, 'utf8'), 'damaged');
});
