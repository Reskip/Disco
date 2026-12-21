import { type resolveMultiTenancyConfig, resolveTenantContext } from '@disco/core/config';
import { runWithTenantDatabaseScope, shortId, UploadRepository } from '@disco/core/db';
import { BadRequest, NotAuthenticated, NotFound } from '@disco/core/feathers';
import type {
  AuthenticatedParams,
  SessionID,
  TenantID,
  UploadOwner,
  UploadRef,
  User,
  UUID,
} from '@disco/core/types';
import { hasMinimumRole, ROLES } from '@disco/core/types';
import type { NextFunction, Request, Response } from 'express';
import {
  getExecutorSessionTokenSessionId,
  isExecutorSessionTokenPayload,
} from './auth/executor-session-token.js';
import { registerHomeWidgets } from './home-widgets/routes.js';
import { registerKnowledgeRoutes } from './knowledge/routes.js';
import type { RegisterRoutesContext } from './register-routes.js';
import { ensureMinimumRole } from './utils/authorization.js';
import {
  createUploadMiddleware,
  enforceTotalUploadSize,
  type StagedMulterFile,
} from './utils/upload.js';
import { getUploadStagingStore } from './utils/upload-staging.js';
import { UploadThumbnailCache } from './utils/upload-thumbnail.js';
import { registerVoiceRoutes } from './voice/routes.js';
export function createUploadAuthMiddleware(input: {
  authentication: {
    create(
      data: { strategy: 'jwt'; accessToken: string },
      params: AuthenticatedParams
    ): Promise<{ user?: User; authentication?: { payload?: unknown } }>;
  };
  multiTenancy: ReturnType<typeof resolveMultiTenancyConfig>;
}) {
  // biome-ignore lint/suspicious/noExplicitAny: Express 5 middleware request augmentation
  return async (req: any, res: any, next: NextFunction) => {
    try {
      const authHeader = req.headers.authorization;
      const token = authHeader?.startsWith('Bearer ') ? authHeader.substring(7) : null;
      if (!token) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const authParams: AuthenticatedParams = { headers: req.headers };
      const result = await input.authentication.create(
        { strategy: 'jwt', accessToken: token },
        authParams
      );
      const authenticatedParams = {
        user: result.user,
        provider: 'rest',
        authentication: result.authentication,
        headers: req.headers,
      };
      req.feathers = {
        ...authenticatedParams,
        tenant:
          authParams.tenant ??
          resolveTenantContext(input.multiTenancy, {
            params: {
              authentication: result.authentication,
              headers: req.headers,
            },
            authPayload: result.authentication?.payload,
            headers: req.headers,
          }),
      };
      next();
    } catch (error) {
      console.error('❌ [Upload Auth] Authentication failed:', error);
      res.status(401).json({ error: 'Authentication required' });
    }
  };
}

export function resolveExecutorUploadReadOwner(
  claims: Record<string, unknown> | undefined,
  uploadRef: string
): { tenantId: TenantID; sessionId: SessionID; createdBy: UUID; ref: UploadRef } | null {
  if (
    isExecutorSessionTokenPayload(claims) &&
    typeof claims.tenant_id === 'string' &&
    typeof claims.sub === 'string'
  ) {
    const sessionId = getExecutorSessionTokenSessionId(claims);
    if (!sessionId) return null;
    return {
      tenantId: claims.tenant_id as TenantID,
      sessionId: sessionId as SessionID,
      createdBy: claims.sub as UUID,
      ref: uploadRef as UploadRef,
    };
  }

  return null;
}

export function resolveUploadHttpRange(
  rangeHeader: string | undefined,
  size: number
): { offset: number; length?: number; contentRange?: string } | null {
  if (!rangeHeader) return { offset: 0 };
  const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
  if (!match) return null;
  const offset = Number(match[1]);
  const end = match[2] ? Number(match[2]) : size - 1;
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(end) ||
    end < offset ||
    offset >= size
  ) {
    return null;
  }
  const length = Math.min(end, size - 1) - offset + 1;
  return { offset, length, contentRange: `bytes ${offset}-${offset + length - 1}/${size}` };
}

export async function registerUploadRoutes(
  { app, db, config, sessionsService }: RegisterRoutesContext,
  multiTenancy: ReturnType<typeof resolveMultiTenancyConfig>
) {
  // ============================================================================
  // File upload endpoint
  // ============================================================================

  const uploadRepo = new UploadRepository(db);
  const uploadMiddleware = createUploadMiddleware(getUploadStagingStore());

  // Executor-only data plane for staged upload materialization. The scoped
  // service token stays in the Authorization header (never URL/query/logs) and
  // binds exactly one tenant + session + upload handle.
  // biome-ignore lint/suspicious/noExplicitAny: Express route method not on FeathersJS Application type
  (app as any).get('/executor/uploads/:uploadRef/content', async (req: any, res: any) => {
    try {
      const authHeader = req.headers.authorization;
      if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      const authParams: AuthenticatedParams = { headers: req.headers };
      const result = await app.service('authentication').create(
        {
          strategy: 'jwt',
          accessToken: authHeader.slice(7),
        },
        authParams
      );
      const claims = result.authentication?.payload as Record<string, unknown> | undefined;
      const uploadRef = req.params.uploadRef;
      const authority = resolveExecutorUploadReadOwner(claims, uploadRef);
      if (!authority) {
        return res.status(403).json({ error: 'Upload transfer capability denied' });
      }
      const upload = await runWithTenantDatabaseScope(db, authority.tenantId, () =>
        uploadRepo.findOwned(authority.tenantId, authority.ref)
      );
      if (
        upload?.status !== 'active' ||
        upload.sessionId !== authority.sessionId ||
        upload.createdBy !== authority.createdBy
      ) {
        return res.status(403).json({ error: 'Upload transfer capability denied' });
      }
      const owner = {
        ...authority,
        agentId: upload.agentId,
      };
      const store = getUploadStagingStore();
      const metadata = await store.inspect(owner);
      const stream = await store.read(owner);
      res.status(200);
      res.setHeader('Content-Type', metadata.mimeType || 'application/octet-stream');
      res.setHeader('Content-Length', String(metadata.size));
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      stream.once('error', (error) => {
        if (!res.headersSent) res.status(500);
        res.destroy(error as Error);
      });
      res.once('close', () =>
        (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.()
      );
      stream.pipe(res);
    } catch (error) {
      const status = (error as { status?: number }).status ?? 404;
      if (!res.headersSent) res.status(status).json({ error: 'Upload transfer unavailable' });
      else res.destroy();
    }
  });

  const DEBUG_UPLOAD = process.env.NODE_ENV !== 'production';

  // biome-ignore lint/suspicious/noExplicitAny: Express 5 type compatibility
  const authorizeUpload: any = async (req: any, res: any, next: any) => {
    try {
      const { sessionId } = req.params;
      const params = req.feathers as AuthenticatedParams;

      ensureMinimumRole(params, ROLES.MEMBER, 'upload files');

      const session = await runWithTenantDatabaseScope(db, params.tenant?.tenant_id, () =>
        sessionsService.get(sessionId, params)
      );
      if (!session) {
        console.error(`❌ [Upload Authz] Session not found: ${shortId(sessionId)}`);
        return res.status(404).json({ error: 'Session not found' });
      }

      if (
        !params.tenant?.tenant_id ||
        !params.user?.user_id ||
        session.created_by !== params.user.user_id
      ) {
        return res.status(403).json({ error: 'Upload ownership context unavailable' });
      }
      req._uploadOwner = {
        tenantId: params.tenant.tenant_id,
        sessionId: session.session_id,
        createdBy: params.user.user_id,
        agentId: session.agent_id ?? null,
      };
      next();
    } catch (error) {
      next(error);
    }
  };

  // biome-ignore lint/suspicious/noExplicitAny: Express 5 + multer type compatibility
  const uploadHandler: any = async (req: any, res: any, next: any) => {
    try {
      if (DEBUG_UPLOAD) {
        console.log('🚀 [Upload Handler] Request received');
        console.log('   Headers:', {
          contentType: req.headers['content-type'],
          authorization: req.headers.authorization ? 'present' : 'missing',
          cookie: req.headers.cookie ? 'present' : 'missing',
        });
      }

      const { sessionId } = req.params;
      const { notifyAgent, message } = req.body;
      const files = req.files as StagedMulterFile[];

      if (DEBUG_UPLOAD) {
        console.log(
          `📎 [Upload Handler] Processing for session ${sessionId ? shortId(sessionId) : 'unknown'}`
        );
        console.log(`   Notify agent: ${notifyAgent === 'true' || notifyAgent === true}`);
        console.log(`   Files received: ${files?.length || 0}`);
      }

      const params = req.feathers as AuthenticatedParams;
      if (DEBUG_UPLOAD) {
        console.log(`   Auth params:`, {
          hasUser: !!params?.user,
          userId: params?.user?.user_id ? shortId(params.user.user_id) : undefined,
          provider: params?.provider,
        });
      }

      if (!files || files.length === 0) {
        console.error('❌ [Upload Handler] No files in request');
        return res.status(400).json({ error: 'No files uploaded' });
      }

      const owner = req._uploadOwner as UploadOwner | undefined;
      if (!owner) {
        return res.status(403).json({ error: 'Upload ownership context unavailable' });
      }

      const uploadedFiles = files.map((staged) => ({
        ref: staged.ref,
        filename: staged.name,
        size: staged.size,
        mimeType: staged.mimeType,
        createdAt: staged.createdAt,
        expiresAt: staged.expiresAt,
      }));

      if (DEBUG_UPLOAD) {
        console.log(`   Uploaded ${uploadedFiles.length} file(s):`);
        uploadedFiles.forEach((f) => {
          console.log(`     - ${f.filename} (${(f.size / 1024).toFixed(2)} KB)`);
        });
      }

      let notificationError: string | null = null;
      if ((notifyAgent === 'true' || notifyAgent === true) && message) {
        try {
          const handles = uploadedFiles.map((f) => f.ref).join(', ');
          const promptText = message.replace(/\{filepath\}/g, handles);

          if (DEBUG_UPLOAD) {
            console.log(`   Sending prompt to agent: ${promptText.substring(0, 100)}...`);
          }

          const promptService = app.service('/sessions/:id/prompt');
          // biome-ignore lint/suspicious/noExplicitAny: Express 5 + FeathersJS type mismatch
          const promptParams: any = {
            route: { id: sessionId },
            user: params.user,
            authentication: params.authentication,
            tenant: params.tenant,
          };
          await promptService.create({ prompt: promptText }, promptParams);
        } catch (error) {
          console.error('❌ [Upload Handler] Failed to notify agent:', error);
          notificationError =
            error instanceof Error ? error.message : 'Failed to send notification to agent';
        }
      }

      res.json({
        success: true,
        files: uploadedFiles,
        ...(notificationError && { warning: notificationError }),
      });
    } catch (error) {
      next(error);
    }
  };

  // biome-ignore lint/suspicious/noExplicitAny: Express 5 type compatibility
  const uploadLogger: any = (req: any, res: any, next: any) => {
    if (DEBUG_UPLOAD) {
      console.log('📥 [Upload Route] Request received');
      console.log('   Method:', req.method);
      console.log('   URL:', req.url);
      console.log('   Content-Type:', req.headers['content-type']);
      console.log('   Has auth header:', !!req.headers.authorization);
      console.log(
        '   Session ID param:',
        req.params.sessionId ? shortId(req.params.sessionId) : 'unknown'
      );
    }
    next();
  };

  const uploadAuthMiddleware = createUploadAuthMiddleware({
    authentication: app.service('authentication'),
    multiTenancy,
  });

  registerHomeWidgets(app, db, uploadAuthMiddleware);
  await registerKnowledgeRoutes({ app, db, config, authenticateBrowser: uploadAuthMiddleware });
  registerVoiceRoutes({ app, db, authenticateBrowser: uploadAuthMiddleware });

  // biome-ignore lint/suspicious/noExplicitAny: Express route method not on FeathersJS Application type
  (app as any).post(
    '/sessions/:sessionId/upload',
    uploadLogger,
    uploadAuthMiddleware,
    // biome-ignore lint/suspicious/noExplicitAny: Express 5 type compatibility
    ((req: any, res: any, next: any) => {
      if (DEBUG_UPLOAD) {
        console.log('✅ [Upload Route] Authentication passed');
        console.log(
          '   User:',
          req.feathers?.user?.user_id ? shortId(req.feathers.user.user_id) : 'unknown'
        );
      }
      next();
      // biome-ignore lint/suspicious/noExplicitAny: Express 5 type compatibility
    }) as any,
    // Cheap pre-multer Content-Length check — short-circuits before we spend
    // time writing oversize uploads to disk.
    // biome-ignore lint/suspicious/noExplicitAny: Express 5 type compatibility
    enforceTotalUploadSize() as any,
    authorizeUpload,
    // biome-ignore lint/suspicious/noExplicitAny: Express 5 + multer type compatibility
    uploadMiddleware.array('files', 10) as any,
    // biome-ignore lint/suspicious/noExplicitAny: Express 5 type compatibility
    ((req: any, res: any, next: any) => {
      if (DEBUG_UPLOAD) {
        console.log('✅ [Upload Route] Multer processing complete');
        console.log('   Files parsed:', req.files?.length || 0);
      }
      next();
      // biome-ignore lint/suspicious/noExplicitAny: Express 5 type compatibility
    }) as any,
    uploadHandler,
    // biome-ignore lint/suspicious/noExplicitAny: Express 5 type compatibility
    ((err: any, req: any, res: any, next: any) => {
      console.error('❌ [Upload Route] Error occurred:', err.message);
      console.error('   Stack:', err.stack);
      res.status(err.status || 500).json({
        error: err.message || 'Upload failed',
        details: err.toString(),
      });
      // biome-ignore lint/suspicious/noExplicitAny: Express 5 type compatibility
    }) as any
  );

  type UploadHttpRequest = Request & {
    feathers?: AuthenticatedParams;
    params: { uploadRef: string };
  };
  const uploadThumbnails = new UploadThumbnailCache();
  const loadAuthorizedUpload = async (req: UploadHttpRequest) => {
    const params = req.feathers as AuthenticatedParams;
    const tenantId = params.tenant?.tenant_id;
    const userId = params.user?.user_id as UUID | undefined;
    if (!tenantId || !userId) throw new NotAuthenticated('Authentication required');
    const ref = req.params.uploadRef as import('@disco/core/types').UploadRef;
    const upload = await runWithTenantDatabaseScope(db, tenantId, () =>
      uploadRepo.findOwned(tenantId, ref)
    );
    if (upload?.status !== 'active') throw new NotFound('Upload unavailable');
    if (upload.expiresAt && Date.parse(upload.expiresAt) <= Date.now()) {
      throw new NotFound('Upload unavailable');
    }
    if (upload.createdBy !== userId) throw new NotFound('Upload unavailable');
    return upload;
  };

  // Authorize every derivative request before consulting the cache, including
  // after deletion or expiry. Thumbnail failures never fall back to original bytes.
  // biome-ignore lint/suspicious/noExplicitAny: Express route method not on Feathers Application
  (app as any).get(
    '/uploads/:uploadRef/thumbnail',
    uploadAuthMiddleware,
    async (req: UploadHttpRequest, res: Response, next: NextFunction) => {
      try {
        const upload = await loadAuthorizedUpload(req);
        if (!upload.mimeType.startsWith('image/')) {
          return res.status(415).json({ message: 'Image preview unavailable' });
        }
        const key = JSON.stringify([
          upload.tenantId,
          upload.createdBy,
          upload.sessionId,
          upload.agentId,
          upload.ref,
          upload.checksum,
          upload.size,
        ]);
        let thumbnail: Buffer;
        try {
          thumbnail = await uploadThumbnails.get(key, () =>
            getUploadStagingStore().read({
              tenantId: upload.tenantId,
              createdBy: upload.createdBy,
              sessionId: upload.sessionId,
              agentId: upload.agentId,
              ref: upload.ref,
            })
          );
        } catch {
          return res.status(415).json({ message: 'Image preview unavailable' });
        }
        if (res.destroyed) return;
        res.setHeader('Content-Type', 'image/webp');
        res.setHeader('Content-Length', String(thumbnail.length));
        res.setHeader('Cache-Control', 'private, max-age=604800, immutable');
        res.setHeader('Vary', 'Authorization, Cookie');
        res.setHeader('ETag', `"${upload.ref}-${upload.size}-thumb-v1"`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.send(thumbnail);
      } catch (error) {
        next(error);
      }
    }
  );

  // User Settings: owner-scoped logical upload inventory.
  // biome-ignore lint/suspicious/noExplicitAny: Express route method not on Feathers Application
  (app as any).get(
    '/uploads',
    uploadAuthMiddleware,
    async (req: UploadHttpRequest, res: Response, next: NextFunction) => {
      try {
        const params = req.feathers as AuthenticatedParams;
        if (!params.tenant?.tenant_id || !params.user?.user_id) {
          throw new NotAuthenticated('Authentication required');
        }
        const tenantId = params.tenant.tenant_id;
        const userId = params.user.user_id as UUID;
        const uploads = await runWithTenantDatabaseScope(db, tenantId, () =>
          uploadRepo.listByUploader(tenantId, userId)
        );
        res.json({ uploads });
      } catch (error) {
        next(error);
      }
    }
  );

  // biome-ignore lint/suspicious/noExplicitAny: Express route method not on Feathers Application
  (app as any).get(
    '/uploads/:uploadRef/content',
    uploadAuthMiddleware,
    async (req: UploadHttpRequest, res: Response, next: NextFunction) => {
      try {
        const upload = await loadAuthorizedUpload(req);
        const store = getUploadStagingStore();
        const readOwner = {
          tenantId: upload.tenantId,
          sessionId: upload.sessionId,
          createdBy: upload.createdBy,
          agentId: upload.agentId,
          ref: upload.ref,
        };
        const resolvedRange = resolveUploadHttpRange(
          typeof req.headers.range === 'string' ? req.headers.range : undefined,
          upload.size
        );
        if (!resolvedRange) return res.status(416).end();
        const { offset, length, contentRange } = resolvedRange;
        if (contentRange) {
          res.status(206);
          res.setHeader('Content-Range', contentRange);
        }
        const stream = await store.read({ ...readOwner, offset, ...(length ? { length } : {}) });
        res.setHeader('Content-Type', upload.mimeType || 'application/octet-stream');
        res.setHeader('Content-Length', String(length ?? upload.size));
        res.setHeader('Accept-Ranges', 'bytes');
        // Upload objects are immutable for their lifetime. Let the authenticated
        // browser keep them on disk for a week so switching conversations does
        // not repeatedly download the same image or document. Varying on the
        // credential boundary prevents one signed-in account from reusing
        // another account's private cache entry in a shared browser profile.
        res.setHeader('Cache-Control', 'private, max-age=604800, immutable');
        res.setHeader('Vary', 'Authorization, Cookie');
        res.setHeader('ETag', `"${upload.ref}-${upload.size}"`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        const safeInline = new Set([
          'image/png',
          'image/jpeg',
          'image/gif',
          'image/webp',
          'application/pdf',
        ]);
        res.setHeader(
          'Content-Disposition',
          `${safeInline.has(upload.mimeType) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(upload.displayName)}`
        );
        stream.once('error', (error) => res.destroy(error as Error));
        res.once('close', () =>
          (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.()
        );
        stream.pipe(res);
      } catch (error) {
        next(error);
      }
    }
  );

  // biome-ignore lint/suspicious/noExplicitAny: Express route method not on Feathers Application
  (app as any).delete(
    '/uploads/:uploadRef',
    uploadAuthMiddleware,
    async (req: UploadHttpRequest, res: Response, next: NextFunction) => {
      try {
        const upload = await loadAuthorizedUpload(req);
        const params = req.feathers as AuthenticatedParams;
        if (
          upload.createdBy !== params.user?.user_id &&
          !hasMinimumRole(params.user?.role, ROLES.ADMIN)
        ) {
          throw new NotFound('Upload unavailable');
        }
        await getUploadStagingStore().delete({
          tenantId: upload.tenantId,
          sessionId: upload.sessionId,
          createdBy: upload.createdBy,
          agentId: upload.agentId,
          ref: upload.ref,
        });
        await runWithTenantDatabaseScope(db, upload.tenantId, () =>
          uploadRepo.remove(upload.tenantId, upload.ref)
        );
        res.status(204).end();
      } catch (error) {
        next(error);
      }
    }
  );

  // biome-ignore lint/suspicious/noExplicitAny: Express route method not on Feathers Application
  (app as any).patch(
    '/uploads/:uploadRef',
    uploadAuthMiddleware,
    async (req: UploadHttpRequest, res: Response, next: NextFunction) => {
      try {
        const upload = await loadAuthorizedUpload(req);
        const params = req.feathers as AuthenticatedParams;
        if (
          upload.createdBy !== params.user?.user_id &&
          !hasMinimumRole(params.user?.role, ROLES.ADMIN)
        ) {
          throw new NotFound('Upload unavailable');
        }
        const displayName =
          typeof req.body?.displayName === 'string'
            ? [...req.body.displayName]
                .filter((character: string) => {
                  const code = character.charCodeAt(0);
                  return code >= 32 && code !== 127;
                })
                .join('')
                .trim()
                .slice(0, 200)
            : '';
        if (!displayName) throw new BadRequest('displayName is required');
        const updated = await runWithTenantDatabaseScope(db, upload.tenantId, () =>
          uploadRepo.rename(upload.tenantId, upload.ref, displayName)
        );
        res.json({ upload: updated });
      } catch (error) {
        next(error);
      }
    }
  );
}
