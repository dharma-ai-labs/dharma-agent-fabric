import type { Dirent } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';

// Read-only file tools for one task's copy of the repository. On Windows they stand in for the shell of a Codex task.
const MAXIMUM_FILE_BYTES = 5_000_000;
const MAXIMUM_SEARCH_BYTES = 100_000_000;
const MAXIMUM_FILES = 50_000;
const PAGE_CHARACTERS = 8_192;
const PAGE_FILES = 200;
const PAGE_MATCHES = 50;
const LINE_CHARACTERS = 300;

const refused = () => new Error('repository_path_refused');
const slashed = (path: string) => path.split(sep).join('/');

/** The path below `root`, or null when it is outside it or belongs to Git. A colon names a hidden stream on Windows. */
function below(root: string, path: string): string | null {
  const inside = relative(root, path);
  if (isAbsolute(inside)) return null;
  const parts = inside.split(sep);
  return parts[0] === '..' || parts.some(part => part.toLowerCase() === '.git')
    || (process.platform === 'win32' && inside.includes(':')) ? null : inside;
}

export function repositoryFiles(directory: string) {
  /** The real path of a file or folder of the repository copy. A link may only lead to another place inside it. */
  async function locate(path: string): Promise<{ root: string; path: string; inside: string }> {
    const root = await realpath(directory);
    const named = below(directory, resolve(directory, path)) ?? below(root, resolve(root, path));
    if (named === null) throw refused();
    const real = await realpath(resolve(root, named)).catch((error: NodeJS.ErrnoException) => {
      throw error.code === 'ENOENT' || error.code === 'ENOTDIR' ? new Error('repository_path_not_found') : refused();
    });
    const inside = below(root, real);
    if (inside === null) throw refused();
    return { root, path: real, inside: slashed(inside) };
  }

  /** Files in a stable order. Links are left out: what they lead to inside the copy is listed at its own place. */
  async function* walk(root: string, folder: string): AsyncGenerator<string> {
    const entries: Dirent[] = await readdir(folder, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : 1)) {
      const path = resolve(folder, entry.name);
      if (below(root, path) === null) continue;
      if (entry.isDirectory()) yield* walk(root, path);
      else if (entry.isFile()) yield path;
    }
  }

  async function folder(path: string) {
    const located = await locate(path);
    if (!(await stat(located.path)).isDirectory()) throw new Error('repository_path_not_found');
    return located;
  }

  return {
    async read(path: string, offset: number) {
      const located = await locate(path);
      const found = await stat(located.path);
      if (!found.isFile()) throw new Error('repository_file_not_text');
      if (found.size > MAXIMUM_FILE_BYTES) throw new Error('repository_file_too_large');
      const bytes = await readFile(located.path);
      if (bytes.includes(0)) throw new Error('repository_file_not_text');
      const contents = bytes.toString('utf8');
      const end = Math.min(contents.length, offset + PAGE_CHARACTERS);
      return { path: located.inside, offset, nextOffset: end < contents.length ? end : null,
        totalCharacters: contents.length, text: contents.slice(offset, end) };
    },

    async list(directoryPath: string, offset: number) {
      const { root, path } = await folder(directoryPath);
      const files: string[] = [];
      let seen = 0;
      for await (const file of walk(root, path)) {
        if (seen >= MAXIMUM_FILES) return { files, nextOffset: null, complete: false };
        if (files.length === PAGE_FILES) return { files, nextOffset: seen, complete: true };
        if (seen++ >= offset) files.push(slashed(relative(root, file)));
      }
      return { files, nextOffset: null, complete: true };
    },

    async search(query: string, directoryPath: string, offset: number) {
      const { root, path } = await folder(directoryPath);
      const term = query.toLowerCase();
      const matches: Array<{ path: string; line: number; text: string }> = [];
      let seen = 0, files = 0, bytesRead = 0, complete = true;
      for await (const file of walk(root, path)) {
        const { size } = await stat(file);
        if (++files > MAXIMUM_FILES) return { matches, nextOffset: null, complete: false };
        if (size > MAXIMUM_FILE_BYTES) { complete = false; continue; }
        if (bytesRead + size > MAXIMUM_SEARCH_BYTES) return { matches, nextOffset: null, complete: false };
        const bytes = await readFile(file);
        bytesRead += bytes.length;
        if (bytes.includes(0)) continue;
        for (const [index, line] of bytes.toString('utf8').split(/\r?\n/).entries()) {
          const at = line.toLowerCase().indexOf(term);
          if (at < 0) continue;
          if (matches.length === PAGE_MATCHES) return { matches, nextOffset: seen, complete };
          if (seen++ < offset) continue;
          const start = Math.max(0, Math.min(at - LINE_CHARACTERS / 3, line.length - LINE_CHARACTERS));
          matches.push({ path: slashed(relative(root, file)), line: index + 1, text: line.slice(start, start + LINE_CHARACTERS) });
        }
      }
      return { matches, nextOffset: null, complete };
    },
  };
}

async function answer(operation: Promise<unknown>) {
  try {
    return { content: [{ type: 'text' as const, text: JSON.stringify(await operation) }] };
  } catch (error) {
    // Other error text can hold local paths.
    const message = error instanceof Error && /^repository_[a-z_]+$/.test(error.message) ? error.message : 'repository_read_failed';
    return { content: [{ type: 'text' as const, text: message }], isError: true };
  }
}

export function createRepositoryFilesServer(directory: string): McpServer {
  const files = repositoryFiles(directory);
  const server = new McpServer({ name: 'dharma-repository-files', version: '1.0.0' }, { maxToolInputElements: 1_024 });
  const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  const path = z.string().min(1).max(4_096);
  const offset = z.number().int().min(0).max(MAXIMUM_FILE_BYTES).default(0);

  server.registerTool('read_file', {
    description: 'Read one text file of the repository. A long file comes in pages: call again with nextOffset until it is null.',
    inputSchema: z.object({ path, offset }),
    annotations,
  }, input => answer(files.read(input.path, input.offset)));

  server.registerTool('list_files', {
    description: 'List the files of the repository, or of one folder and everything below it. Call again with nextOffset until it is null. '
      + 'complete is false when there are too many files: name a smaller folder.',
    inputSchema: z.object({ directory: path.default('.'), offset }),
    annotations,
  }, input => answer(files.list(input.directory, input.offset)));

  server.registerTool('search_text', {
    description: 'Find a text in the files of the repository, or of one folder, without regard to upper and lower case. '
      + 'Call again with nextOffset until it is null. complete is false when something was too large to search: name a smaller folder.',
    inputSchema: z.object({ query: z.string().min(1).max(256), directory: path.default('.'), offset }),
    annotations,
  }, input => answer(files.search(input.query, input.directory, input.offset)));
  return server;
}

async function main(): Promise<void> {
  const [directory] = process.argv.slice(2);
  if (!directory || !isAbsolute(directory) || !(await stat(directory)).isDirectory()) {
    throw new Error('repository_files_directory_invalid');
  }
  await serveStdio(() => createRepositoryFilesServer(directory));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch(() => {
    console.error('repository_files_server_failed');
    process.exitCode = 1;
  });
}
