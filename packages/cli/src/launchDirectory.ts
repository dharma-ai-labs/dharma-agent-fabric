// The launcher starts npm from a fixed directory and records where it was called. Go back there before anything else
// loads, and keep the record out of the programs this process starts.
const recorded = process.env.DHARMA_LAUNCH_DIRECTORY;
// Git Bash and Cygwin may record their own form of a Windows path, such as /c/work.
const called = process.platform === 'win32' ? recorded?.replace(/^\/(?:cygdrive\/)?([a-z])(?:\/|$)/i, '$1:/') : recorded;
delete process.env.DHARMA_LAUNCH_DIRECTORY;
if (called) {
  process.chdir(called);
  // The launcher's shell left its own directory here.
  if (process.env.PWD !== undefined) process.env.PWD = called;
}

export {};
