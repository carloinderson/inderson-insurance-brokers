import crypto from 'node:crypto';

function safeEqual(a, b) {
    const x = Buffer.from(a);
    const y = Buffer.from(b);

    return x.length > 0 &&
        x.length === y.length &&
        crypto.timingSafeEqual(x, y);
}

export function verifyChallenge(query, token) {
    if (!token || typeof token !== 'string') return null;
    if (query['hub.mode'] !== 'subscribe') return null;

    if (typeof query['hub.verify_token'] !== 'string')
        return null;

    if (!safeEqual(query['hub.verify_token'], token))
        return null;

    const challenge = query['hub.challenge'];

    return typeof challenge === 'string' &&
        challenge.length > 0 &&
        challenge.length <= 256
        ? challenge : null;
}

export function verifySignature(body, signature, secret) {
    if (!Buffer.isBuffer(body)) return false;
    if (typeof secret !== 'string' || !secret) return false;

    if (typeof signature !== 'string' ||
        !/^sha256=[a-f0-9]{64}$/i.test(signature))
        return false;

    const expected = crypto
        .createHmac('sha256', secret)
        .update(body)
        .digest('hex');

    return safeEqual(
        signature.slice(7).toLowerCase(),
        expected
    );
}
