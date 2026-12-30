import { existsSync, readdirSync, readlinkSync } from 'node:fs';
import { win32 } from 'node:path';

// The folder of the installed Codex app: its name holds the app version, its suffix the publisher.
const PACKAGE = /^[A-Za-z]:\\(?:[^\\]+\\)*WindowsApps\\OpenAI\.Codex_[^\\]+__2p2nqsd0c76g0(?=\\)/i;

/**
 * The folder of the installed Codex app's `codex.exe`, or null. The app puts it on PATH only for the commands it runs,
 * so a relay that the logon task starts has a PATH without it. Windows keeps the app's execution aliases pointing into
 * the installed version, so they are read at each call and an app update needs no new setup. Null when PATH already
 * holds a codex: Windows would prefer the app's `codex.exe` to the user's npm `codex.cmd`.
 */
export function windowsCodexAppDirectory(environment: NodeJS.ProcessEnv, options: {platform?: NodeJS.Platform;
  list?: (path: string) => string[]; readLink?: (path: string) => string; exists?: (path: string) => boolean} = {}): string | null {
  const {platform = process.platform, list = readdirSync, readLink = readlinkSync, exists = existsSync} = options;
  const local = environment.LOCALAPPDATA;
  if (platform !== 'win32' || !local || !win32.isAbsolute(local)) return null;
  const onPath = (environment.PATH ?? environment.Path ?? '').split(';').filter(entry => win32.isAbsolute(entry));
  if (onPath.some(entry => ['codex.exe', 'codex.com', 'codex.cmd'].some(name => exists(win32.join(entry, name))))) return null;
  const aliases = win32.join(local, 'Microsoft', 'WindowsApps', 'OpenAI.Codex_2p2nqsd0c76g0');
  let names: string[];
  try { names = list(aliases); } catch { return null; }
  for (const name of names) {
    let target: string;
    try { target = readLink(win32.join(aliases, name)); } catch { continue; }
    const installed = PACKAGE.exec(win32.normalize(target))?.[0];
    if (!installed) continue;
    const resources = win32.join(installed, 'app', 'resources');
    if (exists(win32.join(resources, 'codex.exe'))) return resources;
  }
  return null;
}
