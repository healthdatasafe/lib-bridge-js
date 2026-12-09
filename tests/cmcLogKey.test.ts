import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { logKey } from '../src/cmc/logKey.ts';
import { errorMessage, type Ctx } from '../src/cmc/context.ts';
import { checkScope, newScopeState } from '../src/cmc/invite.ts';

/** B-2026-11-24-8: a CMC log line or error names a relationship by a hash, never by its key (which holds a username). */
describe('[CLK] CMC relationship keys in logs', () => {
  it('[CLK1] logKey is a short stable hash, the HDS Reader engine\'s', () => {
    const key = 'alice--demo.datasafe.dev';
    assert.match(logKey(key), /^[0-9a-f]{12}$/);
    assert.equal(logKey(key), logKey(key));
    assert.notEqual(logKey(key), logKey('bob--demo.datasafe.dev'));
    assert.equal(logKey(key), createHash('sha256').update('log|' + key).digest('hex').slice(0, 12));
    assert.ok(!logKey(key).includes('alice'));
  });

  it('[CLK2] no log call or error of src/cmc interpolates a raw userKey', () => {
    const dir = new URL('../src/cmc/', import.meta.url);
    const raw = /\$\{(?:[a-zA-Z]+\.)?userKey\}/;
    const offenders: string[] = [];
    for (const file of readdirSync(dir).filter(f => f.endsWith('.ts'))) {
      readFileSync(new URL(file, dir), 'utf8').split('\n').forEach((line, i) => {
        if (/logger\.|Error\(/.test(line) && raw.test(line)) offenders.push(`${file}:${i + 1}`);
      });
    }
    assert.deepEqual(offenders, []);
  });
});

/** B-2026-12-03-14: "fetch failed" alone does not tell a DNS loss from a refused connection. */
describe('[CLC] network code of a failed call in CMC logs', () => {
  it('[CLC1] errorMessage appends the cause code, only when it is a string', () => {
    assert.equal(errorMessage(new TypeError('fetch failed', { cause: { code: 'EAI_AGAIN' } })), 'fetch failed (EAI_AGAIN)');
    assert.equal(errorMessage(new Error('x', { cause: { code: 42 } })), 'x');
    assert.equal(errorMessage(new Error('x', { cause: 'y' })), 'x');
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    assert.equal(errorMessage(new TypeError('fetch failed', { cause: new AggregateError([refused, refused]) })), 'fetch failed (ECONNREFUSED)');
    assert.equal(errorMessage(new Error('x')), 'x');
    assert.equal(errorMessage('boom'), 'boom');
    assert.equal(errorMessage(null), 'null');
  });

  it('[CLC2] the scope check logs the code and keeps it out of the public health error', async () => {
    const errors: string[] = [];
    const ctx = {
      o: { scopeStreamId: ':_cmc:apps:x', appCode: 'x' },
      now: () => 1,
      logger: { info: () => {}, warn: () => {}, error: (m: string) => { errors.push(m); } },
      bridge: () => ({ api: async () => { throw new TypeError('fetch failed', { cause: { code: 'EAI_AGAIN' } }); } })
    } as unknown as Ctx;
    const s = newScopeState();
    assert.equal(await checkScope(ctx, s), false);
    assert.equal(await checkScope(ctx, s), false);
    assert.equal(errors.length, 1, 'logged once');
    assert.match(errors[0]!, /^CMC scope FAULTY, first connects will fail: CMC scope: TypeError: fetch failed \(EAI_AGAIN\) \[at .*cmcLogKey\.test\.ts:\d+\)/);
    assert.equal(s.health.lastError, 'CMC scope: fetch failed');
  });
});
