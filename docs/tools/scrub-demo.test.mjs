import test from 'node:test';
import assert from 'node:assert/strict';
import { scrub } from './scrub-demo.mjs';

test('replaces a household name and tailnet addresses, and nothing else', () => {
  assert.equal(scrub("t:'Example Household',a:'100.101.2.3:8123',v:'100.20.1.1',w:'192.168.0.2'"),
    "t:'Demo Household',a:'100.64.0.50:8123',v:'100.20.1.1',w:'192.168.0.2'");
});
