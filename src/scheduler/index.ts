import { callMcpTool } from '../connectors/mcp-client.js';
import { a2aBus } from '../a2a/bus.js';

// Routines are named checks a person runs on demand. Nothing here runs on a timer:
// the platform does no background work, and every run starts from a click or an API call.

interface Routine {
  name: string;
  agent: string;
  description: string;
  handler: () => Promise<unknown>;
  lastRunAt?: number;
  lastError?: string;
  runCount: number;
  errorCount: number;
}

const routines = new Map<string, Routine>();

function define(name: string, agent: string, description: string, handler: () => Promise<unknown>): void {
  routines.set(name, { name, agent, description, handler, runCount: 0, errorCount: 0 });
}

define('aria-lead-scan', 'ARIA', 'Search for FSBO, distressed and motivated-seller leads', async () => {
  const leads = await callMcpTool('search_leads', { criteria: 'FSBO distressed motivated-seller', limit: 20, source: 'manual' });
  a2aBus.broadcast('ARIA', 'lead_alert', { source: 'aria-lead-scan', timestamp: Date.now(), leads });
  return leads;
});

define('mesh-cve-scan', 'MESH', 'Scan for critical and high CVEs', async () => {
  const vulnerabilities = await callMcpTool('scan_vulnerabilities', { scope: 'full', severity: ['critical', 'high'], source: 'manual' });
  a2aBus.broadcast('MESH', 'security_alert', { source: 'mesh-cve-scan', timestamp: Date.now(), vulnerabilities });
  return vulnerabilities;
});

define('forge-fleet-health', 'FORGE', 'Check robot fleet health and alerts', async () => {
  const fleet = await callMcpTool('get_robot_fleet_status', { includeAlerts: true, source: 'manual' });
  a2aBus.broadcast('FORGE', 'fleet_alert', { source: 'forge-fleet-health', timestamp: Date.now(), fleet });
  return fleet;
});

define('infra-cost-scan', 'INFRA', 'Look for infrastructure cost savings', async () => {
  const report = await callMcpTool('optimize_costs', { scope: 'all', source: 'manual' });
  a2aBus.broadcast('INFRA', 'cost_alert', { source: 'infra-cost-scan', timestamp: Date.now(), report });
  return report;
});

define('brain-synthesis', 'BRAIN', 'Ask BRAIN for a cross-domain synthesis', async () => {
  a2aBus.broadcast('BRAIN', 'synthesis_trigger', { source: 'manual', timestamp: Date.now(), trigger: 'manual-synthesis' });
  return { requested: true };
});

/** Runs one routine now. Called only from a person's request. */
export async function runRoutine(name: string): Promise<{ name: string; ok: boolean; result?: unknown; error?: string }> {
  const r = routines.get(name);
  if (!r) throw new Error(`Unknown routine: ${name}`);
  r.lastRunAt = Date.now();
  r.runCount++;
  try {
    const result = await r.handler();
    r.lastError = undefined;
    return { name, ok: true, result };
  } catch (err) {
    r.errorCount++;
    r.lastError = err instanceof Error ? err.message : String(err);
    return { name, ok: false, error: r.lastError };
  }
}

export function getSchedulerStatus() {
  return {
    mode: 'manual',
    note: 'Routines run only when a person starts them. Nothing runs in the background.',
    jobCount: routines.size,
    jobs: Array.from(routines.values()).map((r) => ({
      name: r.name,
      agent: r.agent,
      description: r.description,
      lastRunAt: r.lastRunAt,
      lastError: r.lastError,
      runCount: r.runCount,
      errorCount: r.errorCount,
    })),
  };
}
