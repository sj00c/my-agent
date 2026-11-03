import test from 'node:test';
import assert from 'node:assert/strict';
import { FeatureError } from './feature-context.js';
import { fillableFrames, normalizeFillOrigin, validateFillFields } from './computer-fill.js';

const status = (work: () => unknown) => { try { work(); } catch (error) { return error instanceof FeatureError ? error.status : -1; } return 0; };

test('secure fill only accepts an exact HTTPS (or loopback HTTP) approved origin', () => {
  assert.equal(normalizeFillOrigin('https://shop.example'), 'https://shop.example');
  assert.equal(normalizeFillOrigin('https://shop.example/'), 'https://shop.example');
  assert.equal(normalizeFillOrigin('http://localhost:8080'), 'http://localhost:8080');
  for (const bad of ['https://shop.example/checkout', 'http://shop.example', 'https://user:pass@shop.example', 'javascript:alert(1)', 'shop.example', 'https://shop.example?x=1'])
    assert.equal(status(() => normalizeFillOrigin(bad)), 400, bad);
});

test('secure fill refuses a different top-level origin and never fills cross-origin frames', () => {
  const approved = 'https://shop.example';
  for (const top of ['https://evil.example/checkout', 'https://pay.shop.example/', 'http://shop.example/', 'https://shop.example:8443/', 'about:blank', 'data:text/html,x'])
    assert.equal(status(() => fillableFrames(approved, top, [{ url: top }])), 409, top);
  const frames = [
    { url: 'https://shop.example/checkout', name: 'main' },
    { url: 'https://js.stripe.com/v3/elements-inner-card.html', name: 'stripe' },
    { url: 'https://shop.example/address-frame', name: 'same-origin child' },
    { url: 'about:blank', name: 'blank' },
    { url: 'https://evil.example/shop.example', name: 'lookalike path' },
  ];
  assert.deepEqual(fillableFrames(approved, 'https://shop.example/checkout', frames).map(frame => frame.name), ['main', 'same-origin child']);
});

test('secure fill field list rejects unknown, duplicate, or multi-line values', () => {
  assert.deepEqual(validateFillFields([{ kind: 'cc-number', value: '4111111111111111' }]), [{ kind: 'cc-number', value: '4111111111111111' }]);
  assert.equal(status(() => validateFillFields([])), 400);
  assert.equal(status(() => validateFillFields([{ kind: 'ssn', value: '1' }])), 400);
  assert.equal(status(() => validateFillFields([{ kind: 'cc-csc', value: '1' }, { kind: 'cc-csc', value: '2' }])), 400);
  assert.equal(status(() => validateFillFields([{ kind: 'cc-name', value: 'A\nB' }])), 400);
});
