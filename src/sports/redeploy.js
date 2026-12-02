import { createHash } from 'node:crypto';

import { collections } from './collections.js';

/**
 * Nova publicação do King's Sports só quando os dados mudam.
 *
 * O portal não lê o banco a cada acesso: no build, `scripts/snapshot.mjs` baixa
 * jogos, tabelas, estatísticas e escudos para dentro do site. Para o site
 * refletir dados novos, é preciso um novo build. Este módulo, chamado depois
 * de cada coleta, calcula uma "impressão digital" do que o site mostra (status
 * e placar dos jogos recentes e próximos, e as tabelas). Se ela mudou desde o
 * último build, chama o Deploy Hook da Vercel, respeitando um intervalo mínimo
 * entre builds para não gastar minutos de build à toa.
 *
 * Configuração (variáveis de ambiente do worker):
 *  - SPORTS_DEPLOY_HOOK_URL: URL do Deploy Hook do projeto kings-sports.
 *    Sem ela, nada é feito.
 *  - SPORTS_REDEPLOY_MIN_HOURS: intervalo mínimo entre builds (padrão 3 h).
 */

const KV_KEY = 'kv:snapshot:deploy';
const WINDOW_BACK_MS = 45 * 24 * 60 * 60 * 1000;
const WINDOW_AHEAD_MS = 120 * 24 * 60 * 60 * 1000;

/** Impressão digital do que o portal mostra. Muda com placar, status, horário ou tabela. */
export async function dataFingerprint(db, now = Date.now()) {
  const views = collections(db);
  const fixtures = await views.fixtures
    .find(
      { kickoff: { $gte: new Date(now - WINDOW_BACK_MS), $lt: new Date(now + WINDOW_AHEAD_MS) } },
      { projection: { _id: 1, status: 1, score: 1, kickoff: 1 } }
    )
    .sort({ _id: 1 })
    .toArray();
  const standings = await views.standings
    .find({}, { projection: { _id: 1, rows: 1 } })
    .sort({ _id: 1 })
    .toArray();
  const hash = createHash('sha256');
  for (const f of fixtures) {
    const kickoff = f.kickoff instanceof Date ? f.kickoff.toISOString() : String(f.kickoff);
    hash.update(`${f._id}|${f.status}|${JSON.stringify(f.score ?? null)}|${kickoff}\n`);
  }
  for (const s of standings) {
    const rows = (s.rows ?? []).map((r) => `${r.position}:${r.team}:${r.points ?? ''}:${r.played ?? ''}`).join(',');
    hash.update(`${s._id}|${rows}\n`);
  }
  return hash.digest('hex');
}

export function createSportsRedeployer({
  hookUrl,
  minIntervalMs = 3 * 60 * 60 * 1000,
  logger,
  fetchFn = (...args) => globalThis.fetch(...args),
  now = () => Date.now()
}) {
  let busy = false;

  async function check(db) {
    if (!hookUrl || busy) return { triggered: false, reason: hookUrl ? 'busy' : 'disabled' };
    busy = true;
    try {
      const fingerprint = await dataFingerprint(db, now());
      const kv = collections(db).kv;
      const state = (await kv.findOne({ _id: KV_KEY }))?.value ?? {};
      if (state.fingerprint === fingerprint) return { triggered: false, reason: 'unchanged' };
      const last = typeof state.deployedAt === 'number' ? state.deployedAt : 0;
      if (now() - last < minIntervalMs) return { triggered: false, reason: 'too-soon' };

      const response = await fetchFn(hookUrl, { method: 'POST', signal: AbortSignal.timeout(15_000) });
      if (!response.ok) {
        logger.warn('Deploy Hook do Sports recusou o pedido', { status: response.status });
        return { triggered: false, reason: 'hook-failed' };
      }
      await kv.updateOne(
        { _id: KV_KEY },
        { $set: { value: { fingerprint, deployedAt: now() }, updatedAt: new Date(now()) } },
        { upsert: true }
      );
      logger.info('Novo build do Sports pedido: os dados mudaram');
      return { triggered: true, reason: 'changed' };
    } catch (error) {
      logger.warn('Falha ao verificar se o Sports precisa de novo build', {
        error: error instanceof Error ? error.message : String(error)
      });
      return { triggered: false, reason: 'error' };
    } finally {
      busy = false;
    }
  }

  return { check };
}
