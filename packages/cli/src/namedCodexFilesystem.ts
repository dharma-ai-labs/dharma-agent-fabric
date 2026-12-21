import { constants } from 'node:fs';
import { access, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

// Codex 0.179 execs its sandbox launcher from CODEX_HOME/tmp inside the sandbox, and a
// nested read cannot reopen a denied directory. Deny every other top-level entry instead.
// Entries are listed, never followed: a symlink is denied as a path.
async function codexHomeDenials(home: string): Promise<string[]> {
  // Credentials and state Codex may create after the profile is built stay denied by path.
  const denials = new Set(['auth.json', '.credentials.json', 'sessions', 'archived_sessions', 'history.jsonl', 'log',
    'config.toml', 'AGENTS.md'].map(name => join(home, name)));
  let entries;
  try { entries = await readdir(home, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [...denials].sort();
    throw error;
  }
  for (const entry of entries) {
    if (entry.name !== 'tmp' || !entry.isDirectory()) denials.add(join(home, entry.name));
  }
  return [...denials].sort();
}

// Sandbox children need the installed public provider code, never its private home.
export async function namedCodexFilesystem(input: {
  environment: NodeJS.ProcessEnv; workspace: string; privateRoots: string[]; writeRoots: string[];
  codexHome?: string; nodeExecutable?: string;
}): Promise<{ peer: string; work: string; runtimeRoots: string[]; environment: NodeJS.ProcessEnv; providerExecutable: string;
  additionalFilesystemRules: Readonly<Record<string, 'read' | 'deny'>> }> {
  // A child denial is already covered by its parent. Materializing both can
  // require creating a socket placeholder under a read-only denied directory.
  const codexHome = input.codexHome === undefined ? undefined : resolve(input.codexHome);
  if (codexHome) {
    // The workspace root is readable (and writable for work), so it must never hold the home itself.
    // A missing path resolves through its nearest existing parent, so a symlinked parent cannot hide overlap.
    const real = async (path: string): Promise<string> => realpath(path).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT' || dirname(path) === path) throw error;
      return join(await real(dirname(path)), basename(path));
    });
    const forms = async (path: string) => [resolve(path), await real(resolve(path))];
    const [workspaces, homes] = await Promise.all([forms(input.workspace), forms(codexHome)]);
    if (workspaces.some(workspace => homes.some(home => contains(workspace, home) || contains(home, workspace)))) {
      throw new Error('named_session_provider_home_scope_invalid');
    }
  }
  const privateRoots = [...new Set([...input.privateRoots, ...(codexHome ? await codexHomeDenials(codexHome) : [])]
    .map(root => resolve(root)))];
  const denied = privateRoots.filter(root => !privateRoots.some(parent => parent !== root && contains(parent, root)));
  const runtimeRoots: string[] = [];
  const environment = { ...input.environment };
  let providerExecutable = 'codex';
  if (process.platform === 'linux') {
    let executable: string | undefined;
    for (const root of (input.environment.PATH || '').split(delimiter)) {
      if (!isAbsolute(root)) continue;
      const candidate = join(root, 'codex');
      try { await access(candidate, constants.X_OK); executable = await realpath(candidate); break; }
      catch { /* Continue through the existing provider PATH only. */ }
    }
    if (!executable) throw new Error('named_session_provider_runtime_missing');
    providerExecutable = executable;
    let directory = dirname(executable);
    for (let depth = 0; depth < 5; depth++) {
      let manifest: { name?: string; optionalDependencies?: Record<string, string> } | undefined;
      try { manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')); }
      catch { /* A standalone native executable needs only its exact file. */ }
      if (manifest?.name === '@openai/codex') {
        runtimeRoots.push(directory);
        for (const name of Object.keys(manifest.optionalDependencies || {})) {
          if (name !== `@openai/codex-linux-${process.arch}`) continue;
          const native = join(dirname(directory), name.slice('@openai/'.length));
          try {
            const metadata = JSON.parse(await readFile(join(native, 'package.json'), 'utf8'));
            const alias = manifest.optionalDependencies![name];
            const aliased = typeof alias === 'string' && alias === `npm:@openai/codex@${metadata.version}`;
            if (!(metadata.name === name || metadata.name === '@openai/codex' && aliased)
              || !(await stat(native)).isDirectory()) throw new Error('named_session_provider_runtime_invalid');
            runtimeRoots.push(await realpath(native));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            // Older public distributions embed their vendor binary in the main package.
          }
        }
        break;
      }
      const parent = dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
    if (!runtimeRoots.length) runtimeRoots.push(executable);
    // The minimal profile hides per-user runtimes. Expose the running trusted
    // Node file, not its directory, so tools cannot silently select system Node.
    const nodeExecutable = input.nodeExecutable ?? process.execPath;
    let node: string;
    try {
      if (!isAbsolute(nodeExecutable)) throw new Error('relative_runtime');
      node = await realpath(nodeExecutable);
      if (!(await stat(node)).isFile()) throw new Error('runtime_not_file');
      await access(node, constants.X_OK);
    } catch { throw new Error('named_session_node_runtime_invalid'); }
    if (!runtimeRoots.some(root => contains(root, node))) runtimeRoots.push(node);
    // PATH and the file-level mount must select the same verified runtime.
    // Adding its directory to PATH does not grant directory read access.
    environment.PATH = [dirname(node), ...(environment.PATH || '').split(delimiter)
      .filter(root => root !== dirname(node))].join(delimiter);
  }
  const protectedRoots = codexHome ? [...denied, codexHome] : denied;
  for (const root of runtimeRoots) {
    if (contains(input.workspace, root) || protectedRoots.some(privateRoot => contains(root, privateRoot) || contains(privateRoot, root))) {
      throw new Error('named_session_provider_runtime_scope_invalid');
    }
  }
  const additionalFilesystemRules: Record<string, 'read' | 'deny'> = {};
  for (const root of runtimeRoots) additionalFilesystemRules[root] = 'read';
  for (const root of denied) additionalFilesystemRules[root] = 'deny';
  const shared: Record<string, string> = { ':minimal': 'read', ...additionalFilesystemRules };
  const roots = { '.': 'read', ...Object.fromEntries(input.writeRoots.map(root => [root, 'write'])) };
  const table = (entries: Record<string, string>) => `{${Object.entries(entries)
    .map(([key, value]) => `${JSON.stringify(key)}=${JSON.stringify(value)}`).join(',')}}`;
  const profile = (workspaceRoots: Record<string, string>) => `{${Object.entries(shared)
    .map(([key, value]) => `${JSON.stringify(key)}=${JSON.stringify(value)}`).join(',')},":workspace_roots"=${table(workspaceRoots)}}`;
  return { peer: profile({ '.': 'read' }), work: profile(roots), runtimeRoots, environment, providerExecutable,
    additionalFilesystemRules: Object.freeze(additionalFilesystemRules) };
}
