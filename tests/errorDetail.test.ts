import assert from 'node:assert/strict';
import { errorDetail, errorId, messageIsSafe, safeMessage, topFrames } from '../src/lib/errorDetail.ts';
import { htmlAnswerError } from './helpers/cmcFake.ts';

/** B-2026-12-04-1: an error line carries the message (its values removed) and the first frames, never a bare class. */
describe('[ERD] errors in log lines', () => {
  it('[ERD1] an HTML answer: class, the parse message with the start of the page, and frames', () => {
    const line = errorDetail(htmlAnswerError());
    assert.match(line, /^SyntaxError: Unexpected token '<', "<!DOCTYPE "\.\.\. is not valid JSON \[at htmlAnswerError \(tests\/helpers\/cmcFake\.ts:\d+\)/);
  });

  it('[ERD2] a pryv API error keeps its method and error id, never the server\'s message (it names the user)', () => {
    const e = Object.assign(new Error('Error for api method: "events.get" >> unknown-resource: Unknown user "alice"'), { name: 'PryvError', innerObject: { id: 'unknown-resource' }, status: 404 });
    const line = errorDetail(e);
    assert.match(line, /^PryvError unknown-resource: Error for api method: "events\.get" >> unknown-resource HTTP 404 \[at /);
    assert.ok(!line.includes('alice'));
    assert.equal(errorId(e), 'unknown-resource');
  });

  it('[ERD3] URLs, tokens, addresses, quoted values and subdomain hosts are removed', () => {
    const token = 'ckx1abcdefghijklmnopqrstu';
    const m = safeMessage(new Error(`request to https://${token}@alice.datasafe.dev/alice/events failed, user 'alice' at alice.datasafe.dev for bob@example.com, token ${token}`));
    assert.equal(m, 'request to <url> failed, user \'…\' at *.datasafe.dev for <redacted>, token <redacted>');
    assert.equal(safeMessage(new Error('Unknown referenced stream "hds-reader-x" (unknown-referenced-resource)')), 'Unknown referenced stream "…" (unknown-referenced-resource)');
    assert.equal(safeMessage(new Error('first line\nsecond line with content')), 'first line');
    assert.equal(safeMessage(new Error('x'.repeat(300))).length, 241);
  });

  it('[ERD4] a network failure keeps its cause code; values that are no error still give a line', () => {
    const e = new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    assert.match(errorDetail(e), /^TypeError: fetch failed \(ECONNRESET\) \[at /);
    assert.equal(errorDetail('boom'), 'string', 'a thrown value that is no error: its type only');
    assert.equal(errorDetail('boom', { anyMessage: true }), 'boom');
    assert.equal(errorDetail(null), 'null');
    assert.equal(errorDetail(undefined), 'undefined');
    assert.equal(errorDetail({ id: 'forbidden' }), 'Object forbidden');
    assert.equal(errorDetail(Object.assign(new TypeError('fetch failed'), { stack: undefined })), 'TypeError: fetch failed');
    assert.equal(errorDetail(Object.assign(new TypeError('x'), { stack: undefined })), 'TypeError');
  });

  it('[ERD6] an application error\'s message may carry content: dropped, unless the caller owns its errors', () => {
    const e = Object.assign(new Error('Ferritine 12 µg/l'), { id: 'invalid-parameters-format' });
    assert.match(errorDetail(e), /^Error invalid-parameters-format \[at /);
    assert.match(errorDetail(e, { anyMessage: true }), /^Error invalid-parameters-format: Ferritine 12 µg\/l \[at /);
    assert.equal(messageIsSafe(e), false);
    assert.equal(messageIsSafe(new TypeError('Cannot read properties of undefined (reading \'content\')')), true);
    assert.equal(messageIsSafe(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })), true);
    assert.equal(messageIsSafe(Object.assign(new Error('a check'), { name: 'HDSLibError' })), true);
    assert.equal(messageIsSafe(new Error('Error for api method: "events.get" >> forbidden: …')), true);
    assert.match(errorDetail(new Error('x'), { frames: 0 }), /^Error$/);
    // a library's built-in error that interpolates a value read from a document: not the runtime's phrasing
    assert.equal(errorDetail(new RangeError('Invalid unit µg/l for Ferritine 12'), { frames: 0 }), 'RangeError');
    assert.equal(errorDetail(new TypeError('x.map is not a function'), { frames: 0 }), 'TypeError: x.map is not a function');
  });

  it('[ERD7] V8\'s JSON excerpt never passes, whatever its quotes (Fable\'s review)', () => {
    let e: unknown;
    try { JSON.parse('{"name":"alice",}'); } catch (err) { e = err; }
    const line = errorDetail(e, { frames: 0 });
    assert.ok(!line.includes('alice') && !line.includes('"name"'), line);
    assert.match(line, /^SyntaxError: /);
    try { JSON.parse('alice "x" "y" secret'); } catch (err) { e = err; }
    assert.equal(errorDetail(e, { frames: 0 }), 'SyntaxError: Unexpected token \'a\', "…"... is not valid JSON');
    try { JSON.parse('{"token": "ab12' + 'x'.repeat(5)); } catch (err) { e = err; }
    assert.ok(!errorDetail(e).includes('ab12'), errorDetail(e));
  });

  it('[ERD8] an anonymous async frame is read as a path', () => {
    const e = new Error('x');
    e.stack = ['Error: x', `    at async file://${process.cwd()}/src/x.ts:3:1`, '    at async node:internal/process/task_queues:105:5'].join('\n');
    assert.deepEqual(topFrames(e), ['(src/x.ts:3)']);
  });

  it('[ERD5] frames: where it was thrown, then our own code; Node internals skipped, paths cut', () => {
    const e = new Error('x');
    e.stack = [
      'SyntaxError: x',
      '    at JSON.parse (<anonymous>)',
      '    at parseJSONFromBytes (node:internal/deps/undici/undici:5738:19)',
      '    at async Connection._post (/app/node_modules/pryv/src/Connection.js:284:18)',
      '    at async Connection._chunkedBatchCall (/app/node_modules/pryv/src/Connection.js:200:20)',
      '    at async Connection.api (/app/node_modules/pryv/src/Connection.js:190:7)',
      '    at async readAccessInfo (/app/node_modules/lib-bridge-js/src/lib/grantState.ts:47:17)',
      `    at async scanRelationship (${process.cwd()}/src/scan.ts:64:18)`,
      '    at async /elsewhere/deep/dir/file.ts:3:1'
    ].join('\n');
    assert.deepEqual(topFrames(e), [
      'async Connection._post (pryv/src/Connection.js:284)',
      'async readAccessInfo (lib-bridge-js/src/lib/grantState.ts:47)',
      'async scanRelationship (src/scan.ts:64)'
    ]);
    assert.deepEqual(topFrames(e, 5), [
      'async Connection._post (pryv/src/Connection.js:284)',
      'async Connection._chunkedBatchCall (pryv/src/Connection.js:200)',
      'async readAccessInfo (lib-bridge-js/src/lib/grantState.ts:47)',
      'async scanRelationship (src/scan.ts:64)',
      '(dir/file.ts:3)'
    ]);
  });
});
