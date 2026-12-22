import {canonicalize} from '@dharma-ai-labs/agent-fabric-contracts';
import type {LocalCodexSetupSessionRequest} from '@dharma-ai-labs/agent-fabric-local-vault/setup-session';
import type {AgentFabricClient, DeviceConfig} from '@dharma-ai-labs/agent-fabric-relay-client';

export interface CodexSetupCheckConnection {
  /** Runs one live server read. Only the signed session that carries it is kept, never its answer. */
  read<T>(request: Readonly<LocalCodexSetupSessionRequest>, config: DeviceConfig, open: () => Promise<AgentFabricClient>,
    operation: (client: AgentFabricClient) => Promise<T>): Promise<T>;
  close(): void;
}

/** Everything the open client signs with or sends to. Preferences and the renewable signing keyset are not part of it. */
function enrollment(config: DeviceConfig): string {
  return canonicalize({organizationId: config.organizationId, deviceId: config.deviceId,
    installationId: config.installationId ?? null, hqUrl: config.hqUrl, relayUrl: config.relayUrl,
    publicKeyEd25519: config.publicKeyEd25519, serverPublicKeyEd25519: config.serverPublicKeyEd25519,
    enrolledAt: config.enrolledAt ?? null, setupClaimReference: config.setupClaimReference ?? null,
    setupClaimRepositoryFingerprint: config.setupClaimRepositoryFingerprint ?? null});
}

/** One signed client for the startup checks of one setup request in this process. It grants nothing: each check still
 * reads the server. Any error, or a changed enrollment, refuses that check and drops the client, because its sequence
 * may no longer match the server's; a later check opens a new session. */
export function createCodexSetupCheckConnection(request: Readonly<LocalCodexSetupSessionRequest>): CodexSetupCheckConnection {
  let held: {enrollment: string; client: Promise<AgentFabricClient>} | undefined, closed = false;
  const refused = () => new Error('setup_check_connection_unavailable');
  return Object.freeze({
    async read<T>(current: Readonly<LocalCodexSetupSessionRequest>, config: DeviceConfig,
      open: () => Promise<AgentFabricClient>, operation: (client: AgentFabricClient) => Promise<T>): Promise<T> {
      if (closed || current !== request || config.organizationId !== request.organizationId
        || config.deviceId !== request.deviceId) throw refused();
      const expected = enrollment(config);
      if (held && held.enrollment !== expected) {held = undefined; throw refused();}
      const entry = held ??= {enrollment: expected, client: open()};
      try {
        const client = await entry.client;
        // The client read the enrollment itself when it opened, so compare what it really signs with.
        if (enrollment(client.config) !== expected) throw refused();
        const result = await operation(client);
        if (closed || held !== entry) throw refused();
        return result;
      } catch (error) {if (held === entry) held = undefined; throw error;}
    },
    close() {closed = true; held = undefined;},
  });
}
