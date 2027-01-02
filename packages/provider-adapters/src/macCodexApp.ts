import { existsSync } from 'node:fs';
import { posix } from 'node:path';

// The current app keeps its codex as a package of its own; earlier versions kept the program beside the app's other
// resources. Codex.app is the earlier name of ChatGPT.app; an older copy can be left beside the current one.
const LOCATIONS = ['Contents/Resources/codex-cli/bin', 'Contents/Resources']
  .flatMap(layout => ['ChatGPT.app', 'Codex.app'].map(app => `${app}/${layout}`));

/**
 * The folder of the `codex` inside the ChatGPT (earlier Codex) desktop app for macOS, or null. The app puts it on PATH
 * only for the commands it runs, so a relay that launchd starts has a PATH without it. The folders are looked at on each
 * call, so an app update needs no new setup. Null when PATH already holds a codex: the person's own stays the one that runs.
 */
export function macCodexAppDirectory(environment: NodeJS.ProcessEnv, options: {platform?: NodeJS.Platform;
  exists?: (path: string) => boolean} = {}): string | null {
  const {platform = process.platform, exists = existsSync} = options;
  if (platform !== 'darwin') return null;
  const holdsCodex = (directory: string) => exists(posix.join(directory, 'codex'));
  if ((environment.PATH ?? '').split(':').some(entry => posix.isAbsolute(entry) && holdsCodex(entry))) return null;
  const home = environment.HOME;
  const roots = ['/Applications', ...(home && posix.isAbsolute(home) ? [posix.join(home, 'Applications')] : [])];
  return LOCATIONS.flatMap(location => roots.map(root => posix.join(root, location))).find(holdsCodex) ?? null;
}
