import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import { createWhatsAppWebhookRouter } from '../src/whatsapp-webhook.js';

test('Integrale lokale webhooktest', async () => {
    const app = express();
    const secret = 'synthetic-secret';

    app.use('/disabled', createWhatsAppWebhookRouter());
    app.use('/webhook', createWhatsAppWebhookRouter({
        mode: 'local-test',
        verifyToken: 'synthetic-token',
        appSecret: secret
    }));

    const server = await new Promise(resolve => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    const url = `http://127.0.0.1:${server.address().port}`;

    try {
        let r = await fetch(url + '/disabled');
        assert.equal(r.status, 404);

        r = await fetch(url + '/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=12345');
        assert.equal(r.status, 403);

        r = await fetch(url + '/webhook?hub.mode=subscribe&hub.verify_token=synthetic-token&hub.challenge=12345');
        assert.equal(r.status, 200);
        assert.equal(await r.text(), '12345');

        const event = {
            object: 'whatsapp_business_account',
            entry: [{ changes: [{ value: {
                metadata: { phone_number_id: 'SYNTHETIC_TEST_NUMBER' },
                statuses: [{
                    id: 'synthetic-001',
                    status: 'delivered'
                }]
            }}]}]
        };

        const post = async (payload, valid = true) => {
            const body = JSON.stringify(payload);
            const signature = crypto.createHmac('sha256', secret)
                .update(body).digest('hex');

            return fetch(url + '/webhook', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Hub-Signature-256':
                        valid ? 'sha256=' + signature : 'invalid'
                },
                body
            });
        };

        r = await post(event, false);
        assert.equal(r.status, 401);

        r = await post(event);
        assert.deepEqual(await r.json(), {
            accepted: 1, duplicates: 0
        });

        r = await post(event);
        assert.deepEqual(await r.json(), {
            accepted: 0, duplicates: 1
        });

        event.entry[0].changes[0].value.metadata.phone_number_id =
            'NON_SYNTHETIC_NUMBER';

        r = await post(event);
        assert.equal(r.status, 422);

        console.log('7 HTTP-controles geslaagd.');
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
});
