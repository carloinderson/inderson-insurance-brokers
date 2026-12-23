import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';

import { createStatusStore } from '../src/whatsapp-status-store.js';
import { createWhatsAppWebhookRouter } from '../src/whatsapp-webhook.js';

test('Duurzame database en webhook', async () => {
    const dir = await mkdtemp(
        path.join(tmpdir(), 'iib-db-test-')
    );

    let db;
    let server;

    try {
        db = new PGlite(dir);
        let store = await createStatusStore(db);

        const event = {
            id: 'synthetic-001',
            status: 'delivered'
        };

        assert.deepEqual(await store.record([event]), {
            accepted: 1, duplicates: 0
        });

        assert.deepEqual(await store.record([event]), {
            accepted: 0, duplicates: 1
        });

        await db.close();
        db = new PGlite(dir);
        store = await createStatusStore(db);

        assert.deepEqual(await store.record([event]), {
            accepted: 0, duplicates: 1
        });

        const app = express();
        const secret = 'synthetic-test-secret';

        app.use('/webhook', createWhatsAppWebhookRouter({
            mode: 'local-test',
            verifyToken: 'synthetic-token',
            appSecret: secret,
            statusStore: store
        }));

        server = await new Promise(resolve => {
            const s = app.listen(0,'127.0.0.1', () => resolve(s));
        });

        const body = JSON.stringify({
            object: 'whatsapp_business_account',
            entry: [{ changes: [{ value: {
                metadata: {
                    phone_number_id: 'SYNTHETIC_TEST_NUMBER'
                },
                statuses: [{
                    id: 'synthetic-002',
                    status: 'read'
                }]
            }}]}]
        });

        const signature = crypto.createHmac('sha256', secret)
            .update(body).digest('hex');

        const url =
            `http://127.0.0.1:${server.address().port}/webhook`;

        const post = () => fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Hub-Signature-256': 'sha256=' + signature
            },
            body
        });

        let r = await post();

        assert.equal(r.status, 200);
        assert.deepEqual(await r.json(), {
            accepted: 1, duplicates: 0
        });

        r = await post();

        assert.equal(r.status, 200);
        assert.deepEqual(await r.json(), {
            accepted: 0, duplicates: 1
        });

        const result = await db.query(`
            SELECT COUNT(*)::int AS total
            FROM iib_whatsapp_status_events
        `);

        assert.equal(result.rows[0].total, 2);

        console.log('Databaseopslag, persistentie en deduplicatie geslaagd.');
    } finally {
        if (server) {
            await new Promise(resolve => server.close(resolve));
        }

        if (db) await db.close();

        await rm(dir, {
            recursive: true,
            force: true
        });
    }
});
