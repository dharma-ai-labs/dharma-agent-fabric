import { createRelayGateway, relayLimits } from './gateway.js';
import { createRelayPresence } from './presence.js';

const port = Number(process.env.PORT || 8080);
const hqInternalUrl = process.env.DHARMA_HQ_INTERNAL_URL?.trim();
if (!hqInternalUrl) throw new Error('DHARMA_HQ_INTERNAL_URL is required.');
const limits = relayLimits();
const presence = await createRelayPresence();
const gateway = createRelayGateway({ hqInternalUrl, presence, limits });
const { server } = gateway;

server.listen(port, '0.0.0.0', () => process.stdout.write(`${JSON.stringify({ ok: true, port })}\n`));

const shutdown = () => {
  gateway.close();
  server.close(() => { void presence.close().finally(() => process.exit(0)); });
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
