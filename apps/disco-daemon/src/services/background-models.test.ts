import { createTenantScopedDatabaseProxy } from '@disco/core/db';
import type { CodexModelCatalog } from '@disco/core/types';
import { expect, it } from 'vitest';
import { dbTest } from '../../../../packages/core/src/db/test-helpers';
import { backgroundModelsService, ModelRoutes } from './background-models';

const catalog = async (): Promise<CodexModelCatalog> => ({
  default: 'next',
  source: 'dynamic',
  models: [
    {
      id: 'next',
      displayName: 'new',
      isDefault: true,
      hidden: false,
      supportedReasoningEfforts: ['max'],
    },
    {
      id: 'weak',
      displayName: 'weak',
      isDefault: false,
      hidden: false,
      supportedReasoningEfforts: ['low'],
    },
    { id: 'removed', displayName: 'hidden', isDefault: false, hidden: true },
  ],
});
const report = { type: 'background_model', job: 'memory', revision: '', failed: ['gpt-6.3-astra'] };
dbTest(
  'persists confirmed failover and rejects stale workers or unsupported choices',
  async ({ db }) => {
    const proxy = createTenantScopedDatabaseProxy(db);
    const routes = new ModelRoutes(proxy, 'default');
    await routes.load();
    await routes.report(report, ['command']);
    expect(await routes.notices(catalog)).toEqual([]);
    await Promise.all([routes.report(report, ['memory']), routes.report(report, ['memory'])]);
    const [notice] = await routes.notices(catalog);
    expect(notice).toMatchObject({ active: 'gpt-6.2-astra', options: ['next'], effort: 'max' });
    expect(routes.plan('wikiDecision').models[0]).toBe('gpt-6.3-astra');
    const restart = new ModelRoutes(proxy, 'default');
    await restart.load();
    expect(await restart.notices(catalog)).toEqual([notice]);
    const { revision } = notice;
    await expect(restart.choose('memory', { model: 'weak', revision }, catalog)).rejects.toThrow();
    expect(await restart.choose('memory', { model: 'next', revision }, catalog)).toEqual({
      saved: true,
    });
    await restart.report({ ...report, failed: [...report.failed, 'gpt-6.2-astra'] }, ['memory']);
    expect(await restart.choose('memory', { model: notice.active, revision }, catalog)).toEqual({
      saved: false,
    });
    expect(restart.plan('memory').models[0]).toBe('next');
    expect(await restart.notices(catalog)).toEqual([]);
  }
);
dbTest(
  'handles sequential failures, exhaustion and keeping a working fallback without discovery',
  async ({ db }) => {
    const routes = new ModelRoutes(createTenantScopedDatabaseProxy(db), 'default');
    const { models, revision } = routes.plan('wikiWriting');
    for (let n = 1; n <= models.length; n++)
      await routes.report({ ...report, revision, job: 'wikiWriting', failed: models.slice(0, n) }, [
        'wikiWriting',
      ]);
    const [empty] = await routes.notices(catalog);
    expect(empty).toMatchObject({ active: null, failed: models });
    await routes.report(report, ['memory']);
    const kept = (await routes.notices(catalog)).find((note) => note.job === 'memory');
    expect(
      await routes.choose('memory', { revision: kept?.revision, model: kept?.active }, async () => {
        throw Error();
      })
    ).toEqual({ saved: true });
    expect((await routes.notices(catalog)).map((n) => n.job)).toEqual(['wikiWriting']);
  }
);
it('protects both routes from members, admins and service tokens', async () => {
  const service = backgroundModelsService(catalog);
  for (const user of [
    { role: 'member' },
    { role: 'admin' },
    { role: 'superadmin', _isServiceAccount: true },
  ]) {
    await expect(service.find({ user } as never)).rejects.toThrow('仅超级管理员');
    expect(() => service.patch('memory', {}, { user } as never)).toThrow('仅超级管理员');
  }
});
