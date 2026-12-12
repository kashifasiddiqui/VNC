'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { encryptVncChallenge } = require('../src/vncDes');

test('encryptVncChallenge produces deterministic 16-byte DES-ECB output', () => {
  const challenge = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
  const out1 = encryptVncChallenge(challenge, 'ohmkar12');
  const out2 = encryptVncChallenge(challenge, 'ohmkar12');
  const outDiff = encryptVncChallenge(challenge, 'different');

  assert.equal(out1.length, 16);
  assert.deepEqual(out1, out2);
  assert.notDeepEqual(out1, outDiff);
});
