/**
 * Director Vale: a SQLite Durable Object that runs Shield missions and
 * stores their traces. When the binding is missing, HTTP routes fall
 * back to the in-memory mission store.
 */
import {
  getMission,
  handleShieldRoutes,
  runShieldMission,
  saveMission,
  type ShieldMissionEnv,
  type ShieldMissionRequest,
  shieldErrorStatus,
} from './shield-mission';

export const SHIELD_DIRECTOR_CLASS = 'ShieldDirectorDO';
export const SHIELD_DIRECTOR_BINDING = 'SHIELD_DIRECTOR';
export const SHIELD_DIRECTOR_MIGRATION_TAG = 'v2-shield-director-do';

const INDEX_KEY = 'mission-index';
const MAX_INDEX = 80;

export class ShieldDirectorDO {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: ShieldMissionEnv,
  ) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const cors = new Headers({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });

    const read = url.pathname.match(/^\/api\/shield\/mission\/([^/]+)$/);
    if (read && (request.method === 'GET' || request.method === 'HEAD')) {
      const id = decodeURIComponent(read[1]);
      const stored = await this.ctx.storage.get<string>(id);
      if (!stored) {
        const fallback = getMission(id);
        if (!fallback) return json({ ok: false, error: 'Unknown Shield mission.' }, 404, cors);
        const body = JSON.stringify(fallback);
        return new Response(request.method === 'HEAD' ? null : body, { status: 200, headers: cors });
      }
      return new Response(request.method === 'HEAD' ? null : stored, { status: 200, headers: cors });
    }

    if (url.pathname === '/api/shield/mission' && request.method === 'POST') {
      let body: ShieldMissionRequest = {};
      try {
        body = (await request.json()) as ShieldMissionRequest;
      } catch {
        return json({ ok: false, error: 'Invalid JSON body', autoSign: false }, 400, cors);
      }
      try {
        const report = await runShieldMission({
          body,
          request,
          env: this.env,
          durable: true,
        });
        await this.ctx.storage.put(report.missionId, JSON.stringify(report));
        await this.rememberIndex(report.missionId);
        saveMission(report);
        return json(report, 200, cors);
      } catch (error) {
        return json({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          autoSign: false,
        }, shieldErrorStatus(error), cors);
      }
    }

    return (await handleShieldRoutes(request, this.env, cors)) ?? json({ ok: false, error: 'Not found.' }, 404, cors);
  }

  private async rememberIndex(missionId: string): Promise<void> {
    const existing = (await this.ctx.storage.get<string[]>(INDEX_KEY)) ?? [];
    const next = [missionId, ...existing.filter((id) => id !== missionId)].slice(0, MAX_INDEX);
    await this.ctx.storage.put(INDEX_KEY, next);
  }
}

function json(data: unknown, status: number, cors: Headers): Response {
  return new Response(JSON.stringify(data), { status, headers: cors });
}
