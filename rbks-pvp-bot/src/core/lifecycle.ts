/** Arrêt propre demandé par le bot lui-même (ex. après une restauration) : le superviseur le relance. */
let handler: ((reason: string) => Promise<void> | void) | null = null;

export function setShutdownHandler(fn: (reason: string) => Promise<void> | void): void {
  handler = fn;
}

export function requestShutdown(reason: string): void {
  if (handler) void handler(reason);
  else process.exit(0);
}
