// Runs as the relay does: launchd -> this process -> a child with relayChildEnvironment() -> the provider adapters.
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const [, self, root, out, child] = process.argv;
const cli = join(root, 'node_modules', '@dharma-ai-labs', 'agent-fabric');
const require = createRequire(join(cli, 'package.json'));
if (child) {
  const adapters = await import(pathToFileURL(require.resolve('@dharma-ai-labs/agent-fabric-provider-adapters')).href);
  const result = {};
  for (const item of adapters.providerAdapters) result[item.providerId] = await item.capability();
  writeFileSync(out, JSON.stringify({ path: process.env.PATH, providerPath: adapters.providerProcessEnvironment().PATH, result }, null, 1));
} else {
  const { relayChildEnvironment } = await import(pathToFileURL(join(cli, 'dist', 'credentialEnvironment.js')).href);
  spawnSync(process.execPath, [self, root, out, 'child'], { env: relayChildEnvironment(), stdio: 'inherit', windowsHide: true });
}
