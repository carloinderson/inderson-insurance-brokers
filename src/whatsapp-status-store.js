export async function createStatusStore(db) {
    await db.query(`
        CREATE TABLE IF NOT EXISTS iib_whatsapp_status_events (
            message_id TEXT NOT NULL,
            delivery_status TEXT NOT NULL
                CHECK (delivery_status IN
                    ('sent', 'delivered', 'read', 'failed')),
            recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (message_id, delivery_status)
        )
    `);

    return {
        async record(statuses) {
            const data = statuses.map(s => ({
                id: s.id,
                status: s.status
            }));

            const result = await db.query(`
                INSERT INTO iib_whatsapp_status_events
                    (message_id, delivery_status)
                SELECT id, status
                FROM jsonb_to_recordset($1::jsonb)
                    AS events(id TEXT, status TEXT)
                ON CONFLICT DO NOTHING
                RETURNING message_id
            `, [JSON.stringify(data)]);

            return {
                accepted: result.rows.length,
                duplicates: data.length - result.rows.length
            };
        }
    };
}
