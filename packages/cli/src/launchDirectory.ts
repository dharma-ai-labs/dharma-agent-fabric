// The launcher starts npm from a fixed directory and records where it was called. Go back there before anything else
// loads, and keep the record out of the programs this process starts.
const called = process.env.DHARMA_LAUNCH_DIRECTORY;
delete process.env.DHARMA_LAUNCH_DIRECTORY;
if (called) {
  process.chdir(called);
  // The launcher's shell left its own directory here.
  if (process.env.PWD !== undefined) process.env.PWD = called;
}

export {};
