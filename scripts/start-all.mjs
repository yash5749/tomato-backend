import { spawn } from 'node:child_process';

const roles = [
  { name: 'api', entry: 'dist/src/server.js' },
  { name: 'worker', entry: 'dist/src/worker.js' }
];

let shutdownRequested = false;
let externalShutdown = false;
let remaining = roles.length;
let exitCode = 0;
let forceKillTimer;

const children = roles.map(({ name, entry }) => {
  const child = spawn(process.execPath, [entry], {
    env: process.env,
    stdio: 'inherit'
  });

  child.on('error', (error) => {
    console.error(`Failed to start ${name} process:`, error);
    exitCode = 1;
    stopAll('SIGTERM');
  });

  child.on('close', (code, signal) => {
    remaining -= 1;

    // Either long-running process exiting unexpectedly should stop the whole
    // service. Render must restart the container rather than leave a partial app.
    if (!shutdownRequested) {
      exitCode = code === 0 ? 1 : (code ?? 1);
      console.error(`${name} process exited unexpectedly`, { code, signal });
      stopAll('SIGTERM');
    }

    if (remaining === 0) {
      if (forceKillTimer) clearTimeout(forceKillTimer);
      process.exitCode = externalShutdown ? 0 : exitCode;
    }
  });

  return child;
});

function stopAll(signal) {
  if (shutdownRequested) return;
  shutdownRequested = true;

  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
    }
  }

  forceKillTimer = setTimeout(() => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
  }, 10_000);
  forceKillTimer.unref();
}

process.once('SIGTERM', () => {
  externalShutdown = true;
  stopAll('SIGTERM');
});
process.once('SIGINT', () => {
  externalShutdown = true;
  stopAll('SIGINT');
});

console.info('Tomato Live API and worker started in one free-tier service.');
