import express from 'express';
import {
    verifyChallenge,
    verifySignature
} from './whatsapp-webhook-security.js';

export function createWhatsAppWebhookRouter(options = {}) {
    const router = express.Router();

    // Uitsluitend lokale proefmodus.
    // Productie blijft geblokkeerd.
    if (options.mode !== 'local-test' ||
        !options.verifyToken ||
        !options.appSecret) {
        return router;
    }

    const processed = new Set();

    router.get('/', (req, res) => {
        const challenge = verifyChallenge(
            req.query, options.verifyToken
        );

        if (challenge === null)
            return res.sendStatus(403);

        return res.type('text/plain').send(challenge);
    });

    router.post('/', express.raw({
        type: 'application/json',
        limit: '256kb'
    }), async (req, res) => {
        if (!verifySignature(
            req.body,
            req.get('x-hub-signature-256'),
            options.appSecret
        )) {
            return res.sendStatus(401);
        }

        let event;

        try {
            event = JSON.parse(req.body.toString('utf8'));
        } catch {
            return res.sendStatus(400);
        }

        // Alleen fictieve afleverstatussen toegestaan.
        if (event.object !== 'whatsapp_business_account' ||
            !Array.isArray(event.entry)) {
            return res.sendStatus(422);
        }

        const statuses = [];

        for (const entry of event.entry) {
            for (const change of entry.changes || []) {
                const value = change.value || {};

                if (value.metadata?.phone_number_id !==
                    'SYNTHETIC_TEST_NUMBER') {
                    return res.sendStatus(422);
                }

                if (value.messages || value.contacts ||
                    value.history) {
                    return res.sendStatus(422);
                }

                for (const status of value.statuses || []) {
                    if (typeof status.id !== 'string' ||
                        !status.id.startsWith('synthetic-') ||
                        !['sent', 'delivered', 'read', 'failed']
                            .includes(status.status)) {
                        return res.sendStatus(422);
                    }

                    statuses.push(status);
                }
            }
        }

        if (!statuses.length) return res.sendStatus(422);

        if (options.statusStore) {
            try {
                const result = await options.statusStore.record(statuses);
                return res.json(result);
            } catch {
                return res.sendStatus(503);
            }
        }

        let accepted = 0;
        let duplicates = 0;

        for (const status of statuses) {
            const key = `${status.id}:${status.status}`;

            if (processed.has(key)) {
                duplicates++;
                continue;
            }

            if (processed.size >= 1000) {
                processed.delete(processed.values().next().value);
            }

            processed.add(key);
            accepted++;
        }

        return res.json({ accepted, duplicates });
    });

    return router;
}
