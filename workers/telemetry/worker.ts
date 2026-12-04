import { Signals } from '../../web/src/lib/server/signals';

interface Env {
  DRIVE_SIGNALS: AnalyticsEngineDataset;
  DRIVE_WEB_WORKER: string;
  DRIVE_API_WORKER: string;
}

const outcomes = new Set([
  'ok', 'exception', 'exceededCpu', 'exceededMemory', 'scriptNotFound', 'canceled',
  'killed', 'responseStreamDisconnected', 'internalError', 'unknown'
]);

export default {
  tail(events, env) {
    const signals = new Signals(env.DRIVE_SIGNALS);
    for (const { scriptName, outcome, cpuTime, wallTime, event } of events) {
      const role = scriptName === env.DRIVE_WEB_WORKER ? 'web' : scriptName === env.DRIVE_API_WORKER ? 'api' : null;
      if (!role) continue;
      const status = event && 'response' in event ? event.response?.status ?? 0 : 0;
      signals.worker(role, outcomes.has(outcome) ? outcome : 'unknown', cpuTime, wallTime, status);
    }
  }
} satisfies ExportedHandler<Env>;
