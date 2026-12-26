/** The local emulator of Nexa. For automatic tests: const e = await startEmulator({ project: 'demo-app' }); … await e.stop(); */
export { startEmulator, type Emulator, type Options } from './server.ts';
export { run, runEmulatorCommand } from './run.ts';
