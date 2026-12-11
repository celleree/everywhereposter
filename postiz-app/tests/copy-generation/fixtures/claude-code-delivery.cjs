// Real local persistence, Temporal workers, and a simulated provider HTTP endpoint.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const express = require('express');
const { randomUUID } = require('node:crypto');
const { resolve } = require('node:path');
const { Client, Connection } = require('@temporalio/client');
const { Worker, NativeConnection, bundleWorkflowCode, DefaultLogger } = require('@temporalio/worker');
const { PrismaClient } = require('@prisma/client');
const { OAuthRepository } = require('@gitroom/nestjs-libraries/database/prisma/oauth/oauth.repository');
const { OAuthService } = require('@gitroom/nestjs-libraries/database/prisma/oauth/oauth.service');
const { MediaRepository } = require('@gitroom/nestjs-libraries/database/prisma/media/media.repository');
const { PostsService } = require('@gitroom/nestjs-libraries/database/prisma/posts/posts.service');
const { PostsRepository } = require('@gitroom/nestjs-libraries/database/prisma/posts/posts.repository');
const { PublishingSubmissionService } = require('@gitroom/nestjs-libraries/database/prisma/posts/publishing-submission.service');
const { LinkedinProvider } = require('@gitroom/nestjs-libraries/integrations/social/linkedin.provider');
const { PostActivity } = require('@gitroom/orchestrator/activities/post.activity');
const { ioRedis } = require('@gitroom/nestjs-libraries/redis/redis.service');
const root = resolve(__dirname, '../../..');

async function createSandbox(app, base) {
  const prisma = new PrismaClient({ datasources: { db: { url: process.env.EP_LOCAL_TEST_DB } } });
  const model = { model: prisma };
  const org = await prisma.organization.create({ data: { name: 'Isolated Claude publishing' } });
  const user = await prisma.user.create({ data: {
    email: randomUUID() + '@example.invalid', providerName: 'LOCAL', activated: true, timezone: 0,
    organizations: { create: { organizationId: org.id } },
  } });
  const accounts = await Promise.all(['First', 'Second'].map((name) => prisma.integration.create({ data: {
    name: name + ' fixture account', internalId: randomUUID(), organizationId: org.id,
    providerIdentifier: 'linkedin', type: 'social', token: 'not-a-live-provider-token',
  } })));
  const service = new OAuthService(new OAuthRepository(model, model, model));
  const bytes = execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
  ]);
  const media = new MediaRepository(model, model);
  const asset = await prisma.media.create({ data: { organizationId: org.id, name: 'fixture.mp4',
    path: base + '/fixture/media/fixture.mp4', originalName: 'Fixture video.mp4', type: 'video', fileSize: bytes.length } });
  const received = [];
  const upload = { bytes: 0, finalized: 0, providerId: 'urn:li:video:fixture-video' };
  app.get('/fixture/media/fixture.mp4', (_, res) => res.type('video/mp4').send(bytes));
  app.post('/fixture/linkedin/rest/videos', (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer not-a-live-provider-token');
    if (req.query.action === 'initializeUpload') {
      assert.equal(req.body.initializeUploadRequest.fileSizeBytes, bytes.length);
      return res.json({ value: { video: upload.providerId, uploadInstructions: [{ uploadUrl: base + '/fixture/video-bytes' }] } });
    }
    assert.equal(req.query.action, 'finalizeUpload');
    assert.equal(req.body.finalizeUploadRequest.video, upload.providerId);
    assert.deepEqual(req.body.finalizeUploadRequest.uploadedPartIds, ['fixture-etag']);
    upload.finalized++;
    return res.json({});
  });
  app.put('/fixture/video-bytes', express.raw({ type: 'application/octet-stream' }), (req, res) => {
    assert.ok(bytes.equals(req.body), 'Provider received the stored video bytes');
    upload.bytes += req.body.length;
    res.set('etag', 'fixture-etag').sendStatus(200);
  });
  app.post('/fixture/linkedin/rest/posts', (req, res) => {
    if (req.headers.authorization !== 'Bearer not-a-live-provider-token') return res.sendStatus(401);
    const id = 'urn:li:share:fixture-' + (received.length + 1);
    received.push({ id, body: req.body, at: Date.now() });
    res.set('x-restli-id', id).sendStatus(201);
  });
  const provider = new LinkedinProvider();
  provider.fetch = async (url, options) => {
    if (url === base + '/fixture/video-bytes') return fetch(url, options);
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://api.linkedin.com');
    assert.ok(['/rest/posts', '/rest/videos'].includes(parsed.pathname));
    return fetch(base + '/fixture/linkedin' + parsed.pathname + parsed.search, options);
  };
  const integrations = {
    getIntegrationById: (organizationId, id) => prisma.integration.findFirst({ where: { organizationId, id } }),
    getIntegrationsList: (organizationId) => prisma.integration.findMany({ where: { organizationId } }),
  };
  const address = process.env.EP_LOCAL_TEST_TEMPORAL;
  const connection = await Connection.connect({ address });
  const native = await NativeConnection.connect({ address });
  const client = new Client({ connection });
  const temporal = { client: { getRawClient: () => client } };
  const repo = new PostsRepository(model, model, model, model, model, model);
  const posts = new PostsService(repo, {}, integrations, media, {}, {}, temporal, {}, prisma,
    new PublishingSubmissionService(prisma, repo, temporal));
  const task = new PostActivity({}, posts, {}, { getSocialIntegration: (name) => {
    assert.equal(name, 'linkedin'); return provider;
  } }, integrations, {}, {}, { client: { getRawClient: () => ({ workflow: { start: async (name) => {
    assert.equal(name, 'streakWorkflow'); // No unrelated background work.
  } } }) } }, {});
  const activities = {
    getPostsList: task.getPostsList.bind(task),
    postSocial: task.postSocial.bind(task),
    updatePost: posts.updatePost.bind(posts),
    getIntegrationById: integrations.getIntegrationById,
    changeState: async (id, state) => { await prisma.post.update({ where: { id }, data: { state } }); },
    inAppNotification: async () => {}, sendWebhooks: async () => {},
    internalPlugs: async () => [], globalPlugs: async () => [],
  };
  const workflowBundle = await bundleWorkflowCode({
    workflowsPath: resolve(root, 'apps/orchestrator/src/workflows/post-workflows/post.workflow.v1.0.2.ts'),
    logger: new DefaultLogger('WARN'),
    webpackConfigHook: (config) => {
      for (const rule of config.module.rules) {
        if (rule.use?.loader?.includes('swc-loader')) {
          rule.use.options.swcrc = false; // Ignore the checked-in developer machine base URL.
        }
      }
      config.resolve.alias = { ...config.resolve.alias,
        '@gitroom/nestjs-libraries': resolve(root, 'libraries/nestjs-libraries/src'),
      };
      config.resolve.modules = [resolve(root, 'node_modules'), ...(config.resolve.modules || [])];
      return config;
    },
  });
  const workers = await Promise.all(['main', 'linkedin'].map((taskQueue) => Worker.create({
    connection: native, taskQueue, workflowBundle, activities, maxConcurrentActivityTaskExecutions: 4,
  })));
  const runs = workers.map((worker) => worker.run());
  return {
    prisma, org, user, accounts, received, service, client, asset, upload,
    resolveService: (name) => ({
      OAuthService: service, IntegrationService: integrations, PostsService: posts, MediaService: media,
      PermissionsService: { check: async () => ({ can: () => true }) },
    })[name] || {},
    close: async () => {
      for (const worker of workers) if (worker.getState() === 'RUNNING') worker.shutdown();
      await Promise.allSettled(runs);
      await native.close();
      await connection.close();
      await prisma.$disconnect();
      await ioRedis.quit();
    },
  };
}
module.exports = { createSandbox };
