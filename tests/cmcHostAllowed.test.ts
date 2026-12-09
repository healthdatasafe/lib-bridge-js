import assert from 'node:assert/strict';
import { pryv } from 'hds-lib';
import { hostAllowed, type Ctx } from '../src/cmc/context.ts';
import { apiEndpointHostAllowed, apiEndpointHostPattern } from '../src/index.ts';

const allowed = (apiEndpoint: string, hostPattern: RegExp | null = /(^|\.)platform\.example$/) =>
  hostAllowed({ o: { hostPattern } } as unknown as Ctx, apiEndpoint);

describe('[CMHA] cmc hostAllowed', function () {
  it('[CMHA1] accepts the forms the platform gives, and the connection goes to the checked host', () => {
    for (const e of ['https://tok@abc.platform.example/', 'https://tok@platform.example/abc/', 'https://tok@platform.example/abc', 'https://tok@platform.example:4443/abc/']) {
      assert.equal(allowed(e), true, e);
      assert.equal(new URL(new pryv.Connection(e).endpoint).host, new URL(e).host, e);
    }
  });

  it('[CMHA2] refuses an endpoint pryv.Connection would not send to the checked host, and any other form', () => {
    for (const e of [
      'https://tok@abc.platform.example/events/e1/f1/',
      'https://tok@abc.platform.example/abc/events/e1/f1/',
      'https://tok@abc.platform.example/abc/events/e1/f1',
      'https://tok@abc.platform.example/x://y@z/',
      'http://tok@abc.platform.example/abc/',
      'data://tok@abc.platform.example/,x/',
      'https://tok@abc.platform.example:443/abc/',
      'a' + '://a'.repeat(4000),
      'https://' + 'a'.repeat(4000) + '@abc.platform.example/',
      'https://tok@abc.platform.example/@other.test/',
      'https://tok@abc.platform.example/x@other.test/',
      'https://tok@abc.platform.example/?@other.test/',
      'https://tok@abc.platform.example/#@other.test/',
      'https://tok@other.test/?@abc.platform.example/',
      'https://tok:pass@abc.platform.example/',
      'https://tok@abc.platform.example/?q=1',
      'https:tok@abc.platform.example/',
      'https://tok@other.test/',
      'not-a-url',
      ''
    ]) assert.equal(allowed(e), false, e);
  });

  it('[CMHA3] no pattern accepts nothing', () => {
    assert.equal(allowed('https://tok@abc.platform.example/', null), false);
  });

  it('[CMHA4] exported for bridges: apiEndpointHostPattern anchors at the end, empty is none; a non-string is refused', () => {
    const p = apiEndpointHostPattern('\\.platform\\.example');
    assert.equal(apiEndpointHostAllowed('https://tok@abc.platform.example/', p), true);
    assert.equal(apiEndpointHostAllowed('https://tok@abc.platform.example.evil.test/', p), false, 'anchored at the end');
    assert.equal(apiEndpointHostPattern('^demo\\.platform\\.example$')!.source, '^demo\\.platform\\.example$', 'kept as is when anchored');
    assert.equal(apiEndpointHostPattern(''), null);
    assert.equal(apiEndpointHostPattern(undefined), null);
    for (const v of [undefined, null, 42, { toString: () => 'https://tok@abc.platform.example/' }]) assert.equal(apiEndpointHostAllowed(v, p), false);
  });
});
