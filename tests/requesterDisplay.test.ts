import assert from 'node:assert/strict';
import { requesterDisplayProblems, checkedRequesterDisplay } from '../src/lib/requesterDisplay.ts';

describe('[RQDP] requesterDisplay check (open-pryv.io rc.94 rules)', function () {
  it('[RQDP1] not set, a plain name, a localized name with purpose and logo are valid', function () {
    assert.deepEqual(requesterDisplayProblems(undefined), []);
    assert.deepEqual(requesterDisplayProblems(null), []);
    assert.deepEqual(requesterDisplayProblems({ name: 'ChartNeo' }), []);
    assert.deepEqual(requesterDisplayProblems({
      name: { en: 'Mira', fr: 'Mira' },
      purpose: { en: 'Imports your Mira readings', fr: 'Importe vos mesures Mira' },
      logoUri: 'https://healthdatasafe.github.io/logo.png'
    }), []);
    assert.deepEqual(requesterDisplayProblems({ name: 'Cycle ❤️ app' }), [], 'emoji presentation after an emoji is fine');
    assert.deepEqual(requesterDisplayProblems({ name: 'x'.repeat(64) }), []);
  });

  it('[RQDP2] refuses what the core refuses with a 400', function () {
    const bad = (v: unknown) => requesterDisplayProblems(v).length > 0;
    assert.ok(bad('ChartNeo'), 'not an object');
    assert.ok(bad({}), 'no name');
    assert.ok(bad({ name: '   ' }), 'empty once trimmed');
    assert.ok(bad({ name: 'x'.repeat(65) }), 'too long');
    assert.ok(bad({ name: '---' }), 'no letter or digit');
    assert.ok(bad({ name: 'bad​name' }), 'zero-width space');
    assert.ok(bad({ name: 'bad‍name' }), 'zero-width joiner');
    assert.ok(bad({ name: 'evil‮name' }), 'bidi override');
    assert.ok(bad({ name: 'two\nlines' }), 'control character');
    assert.ok(bad({ name: 'A️' }), 'variation selector after a letter');
    assert.ok(bad({ name: 'ㅤMira' }), 'Hangul filler');
    assert.ok(bad({ name: 'Mira', purpose: 'p'.repeat(141) }), 'purpose too long');
    assert.ok(bad({ name: {} }), 'no language');
    assert.ok(bad({ name: 'Mira', logoUri: 'http://example.com/l.png' }), 'logo not https');
    assert.ok(bad({ name: 'Mira', logoUri: 'https://u:p@example.com/l.png' }), 'logo with user info');
    assert.ok(bad({ name: 'Mira', logoUri: 'https://example.com/l.png#x' }), 'logo with a fragment');
  });

  it('[RQDP3] checkedRequesterDisplay throws with the problems, returns the value or null', function () {
    assert.equal(checkedRequesterDisplay(undefined), null);
    assert.deepEqual(checkedRequesterDisplay({ name: 'ChartNeo' }), { name: 'ChartNeo' });
    assert.throws(() => checkedRequesterDisplay({ name: 'bad​name' }), /Invalid service:requesterDisplay: requesterDisplay.name/);
  });
});
