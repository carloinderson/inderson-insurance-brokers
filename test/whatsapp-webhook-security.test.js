import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
    verifyChallenge,
    verifySignature
} from '../src/whatsapp-webhook-security.js';

const secret = 'synthetic-test-secret';
const body = Buffer.from('{"test":true}');

const signature = 'sha256=' + crypto
    .createHmac('sha256', secret)
    .update(body)
    .digest('hex');

test('Geldig verificatieverzoek', () => {
    assert.equal(verifyChallenge({
        'hub.mode': 'subscribe',
        'hub.verify_token': 'test-token',
        'hub.challenge': '12345'
    }, 'test-token'), '12345');
});

test('Ongeldig verificatietoken geweigerd', () => {
    assert.equal(verifyChallenge({
        'hub.mode': 'subscribe',
        'hub.verify_token': 'incorrect',
        'hub.challenge': '12345'
    }, 'test-token'), null);
});

test('Geldige handtekening geaccepteerd', () => {
    assert.equal(
        verifySignature(body, signature, secret),
        true
    );
});

test('Gemanipuleerd bericht geweigerd', () => {
    assert.equal(
        verifySignature(
            Buffer.from('{"test":false}'),
            signature,
            secret
        ),
        false
    );
});
