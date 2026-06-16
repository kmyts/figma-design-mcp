import { startHttpServer } from './http.js';
import { startTimeoutSweep } from './queue.js';

startHttpServer();
startTimeoutSweep();

console.error('[figma-design] bridge daemon started');
