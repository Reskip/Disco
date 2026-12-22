import {
  AppVariableRepository,
  assertTenantWritable,
  runWithTenantDatabaseScope,
  type TenantScopeAwareDatabase,
} from '@disco/core/db';
import type { Application } from '@disco/core/feathers';
import {
  type AuthenticatedParams,
  HOME_GUIDE_VERSION,
  type KnowledgeOwner,
} from '@disco/core/types';
import { type ErrorRequestHandler, type Request, type RequestHandler, Router } from 'express';
import { z } from 'zod';
import { isExecutorSessionTokenPayload } from '../auth/executor-session-token.js';
import type { KnowledgeRuntime } from '../knowledge/runtime.js';
import { checkSize, digest, draft, WidgetError, widget, widgetId } from './schema.js';
import { checkOwner, HomeWidgetService } from './service.js';
import { presentation, ref, WidgetStudio } from './studio.js';

export function browserOwner(params?: AuthenticatedParams): KnowledgeOwner {
  const user = params?.user;
  if (
    !user?.user_id ||
    !params?.tenant?.tenant_id ||
    user._isServiceAccount ||
    isExecutorSessionTokenPayload(params.authentication?.payload)
  )
    throw new WidgetError('请使用本人账号登录', 401);
  return { userId: user.user_id, tenantId: params.tenant.tenant_id };
}
export function registerHomeWidgets(
  app: Application,
  db: TenantScopeAwareDatabase,
  auth: RequestHandler,
  service = new HomeWidgetService(
    db,
    undefined,
    undefined,
    undefined,
    () => (app.get('knowledgeRuntime') as KnowledgeRuntime | undefined)?.library
  )
) {
  const router = Router();
  const owner = (req: Request) =>
    browserOwner((req as Request & { feathers?: AuthenticatedParams }).feathers);
  router.use(auth);
  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    if (
      req.method !== 'GET' &&
      (!req.is('application/json') || req.headers['sec-fetch-site'] === 'cross-site')
    )
      throw new WidgetError('请从主页操作控件', 403);
    // A tab opened before logout or account switching must never write its stale draft.
    const account = owner(req);
    if (
      req.headers['x-disco-widget-owner'] !== account.userId ||
      req.headers['x-disco-widget-tenant'] !== encodeURIComponent(account.tenantId)
    )
      throw new WidgetError('当前账号已变化，请重新打开主页', 409);
    if (req.body) checkSize(req.body, 2 * 1024 * 1024);
    next();
  });
  const guide = (req: Request, finish: boolean) => {
    const account = owner(req);
    return runWithTenantDatabaseScope(db, account.tenantId, async (tx) => {
      // Marking a guide read is a personal preference, including for viewers.
      await checkOwner(tx, account, false);
      if (finish) await assertTenantWritable(tx, account.tenantId);
      const variables = new AppVariableRepository(tx);
      const key = digest([account.tenantId, account.userId, HOME_GUIDE_VERSION]);
      const namespace = 'home-guide';
      if (finish) await variables.setIfAbsent({ namespace, key, value: 'done' });
      return {
        version: HOME_GUIDE_VERSION,
        completed: finish || !!(await variables.find(namespace, key)),
      };
    });
  };
  router.get('/guide', async (req, res) => res.json(await guide(req, false)));
  router.post('/guide/complete', async (req, res) => {
    z.object({ version: z.literal(HOME_GUIDE_VERSION) })
      .strict()
      .parse(req.body);
    res.json(await guide(req, true));
  });
  const studio = new WidgetStudio(db, service);
  router.get('/studio', async (req, res) => {
    const id = z.string().parse(req.query.id);
    res.json({ session: await studio.find(owner(req), { id }) });
  });
  router.get('/studio/:sid', async (req, res) => {
    const version = ref.optional().parse(req.query.version);
    const since = z.string().max(64).optional().parse(req.query.since);
    res.json(await studio.read(owner(req), req.params.sid, version, since));
  });
  router.post('/studio/:sid/display', async (req, res) => {
    await studio.report(owner(req), req.params.sid, presentation.parse(req.body));
    res.json({ ok: true });
  });
  router.get('/', async (req, res) => {
    const width = Number(req.query.width);
    const display =
      Number.isInteger(width) &&
      width >= 220 &&
      width <= 1400 &&
      ['light', 'dark'].includes(String(req.query.mode))
        ? { width, dark: req.query.mode === 'dark' }
        : undefined;
    res.json(await service.load(owner(req), req.query.snapshot === '1', display));
  });
  router.put('/', async (req, res) =>
    res.json(await service.save(owner(req), draft.parse(req.body)))
  );
  router.post('/confirm-rebuild', async (req, res) => {
    const { id, action, token } = z
      .object({
        id: widgetId,
        action: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
        token: z.string().uuid(),
      })
      .strict()
      .parse(req.body);
    res.json(await service.confirmRebuild(owner(req), id, action, token));
  });
  router.post('/preview', async (req, res) => {
    const { card, data } = z
      .object({ card: widget, data: z.unknown().optional() })
      .strict()
      .parse(req.body);
    res.json(await service.preview(owner(req), card, data));
  });
  // Stale tabs cannot bypass the studio's reviewed plan or send a second model request.
  router.post('/assistant', (_req, res) => {
    res.status(410).json({ message: '控件编辑已移到聊天中，请刷新主页后重新打开控件。' });
  });
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    if (error instanceof z.ZodError)
      res.status(400).json({ message: '这次修改没有生效，请重新描述想要的效果' });
    else if (error instanceof WidgetError)
      res.status(error.status).json({ message: error.message });
    else res.status(500).json({ message: '控件操作暂时不可用，请重试' });
  };
  router.use(errors);
  (app as unknown as { use(path: string, handler: RequestHandler): void }).use(
    '/home-widgets',
    router
  );
}
