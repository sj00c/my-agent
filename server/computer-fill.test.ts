import test from 'node:test';
import assert from 'node:assert/strict';
import { FeatureError } from './feature-context.js';
import { fillableFrames } from './computer-fill.js';

const status = (work: () => unknown) => { try { work(); } catch (error) { return error instanceof FeatureError ? error.status : -1; } return 0; };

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
