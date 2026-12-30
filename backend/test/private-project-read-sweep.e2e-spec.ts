import { randomUUID } from 'crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ProjectVisibility, Role, User } from '@prisma/client';
import * as request from 'supertest';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/prisma/prisma.service';
import { PublicRateLimitGuard } from './../src/modules/public/guards/public-rate-limit.guard';

/**
 * Calls every GET route there is, and the search routes, as people who belong to
 * the organization or workspace around a project but may not open it, and looks
 * for that project's data in the answers.
 *
 * The routes come from the running application, so a new one is covered as soon
 * as it exists. When this fails, filter that route's query with
 * AccessControlService.getReachableProjectFilter or check the project with
 * getProjectAccess. Do not add the route to a list of exceptions.
 */
describe('Private project data on read routes (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;

  let owner: User;
  let workspaceMember: User;
  let organizationViewer: User;
  let org: { id: string; slug: string };
  let workspace: { id: string; slug: string };
  let hidden: Seeded;
  let internal: Seeded;

  interface Seeded {
    /** Part of every name, title, text and address that belongs to the project. */
    marker: string;
    projectId: string;
    projectSlug: string;
    memberId: string;
    ids: Record<string, string>;
    slugs: string[];
  }

  const uid = () => randomUUID().replace(/-/g, '').slice(0, 10);
  const makeUser = (name: string) =>
    prisma.user.create({
      data: {
        email: `${name}-${uid()}@example.com`,
        username: `${name}_${uid()}`,
        firstName: name,
        lastName: 'User',
        role: Role.MEMBER,
        status: 'ACTIVE',
      },
    });

  async function seedProject(
    visibility: ProjectVisibility,
    statusId: string,
    workflowId: string,
  ): Promise<Seeded> {
    const marker = `zq${uid()}`;
    // Belongs to the project alone, so only its member lists can name them.
    const member = await makeUser(`${marker}person`);
    const project = await prisma.project.create({
      data: {
        name: `${marker} project`,
        slug: `${marker}-project`,
        workspaceId: workspace.id,
        visibility,
        createdBy: owner.id,
        workflowId,
        color: '#000000',
      },
    });
    const projectId = project.id;
    const projectMember = await prisma.projectMember.create({
      data: { userId: member.id, projectId, role: Role.MEMBER },
    });
    await prisma.projectMember.create({
      data: { userId: owner.id, projectId, role: Role.OWNER },
    });
    const sprint = await prisma.sprint.create({
      data: { name: `${marker} sprint`, slug: `${marker}-sprint`, projectId, status: 'ACTIVE' },
    });
    const makeTask = (n: number, parentTaskId?: string) =>
      prisma.task.create({
        data: {
          title: `${marker} task ${n}`,
          slug: `${marker}-task-${n}`,
          description: `${marker} description`,
          taskNumber: n,
          projectId,
          statusId,
          sprintId: sprint.id,
          parentTaskId,
          dueDate: new Date(),
          startDate: new Date(),
          createdBy: owner.id,
          assignees: { create: [{ userId: member.id }] },
          reporters: { create: [{ userId: owner.id }] },
        },
      });
    const task = await makeTask(1);
    const second = await makeTask(2);
    await makeTask(3, task.id);
    const taskId = task.id;
    const label = await prisma.label.create({
      data: { name: `${marker} label`, color: '#222222', projectId },
    });
    await prisma.taskLabel.create({ data: { taskId, labelId: label.id } });
    const comment = await prisma.taskComment.create({
      data: { content: `${marker} comment`, taskId, authorId: member.id },
    });
    await prisma.taskComment.create({
      data: {
        content: `${marker} reply`,
        taskId,
        authorId: member.id,
        parentCommentId: comment.id,
      },
    });
    const attachment = await prisma.taskAttachment.create({
      data: { fileName: `${marker}.txt`, fileSize: 1, mimeType: 'text/plain', taskId },
    });
    const timeEntry = await prisma.timeEntry.create({
      data: { timeSpent: 5, description: `${marker} work`, taskId, userId: member.id },
    });
    const watcher = await prisma.taskWatcher.create({ data: { taskId, userId: member.id } });
    const dependency = await prisma.taskDependency.create({
      data: { dependentTaskId: taskId, blockingTaskId: second.id, createdBy: owner.id },
    });
    const rule = await prisma.automationRule.create({
      data: {
        name: `${marker} rule`,
        triggerType: 'TASK_CREATED',
        actionType: 'ASSIGN_TASK',
        triggerConfig: {},
        actionConfig: {},
        projectId,
      } as any,
    });
    await prisma.recurringTask.create({
      data: { taskId, recurrenceType: 'DAILY', endType: 'NEVER', nextOccurrence: new Date() },
    });
    for (const [entityType, entityId] of [
      ['Task', taskId],
      ['Project', projectId],
    ]) {
      await prisma.activityLog.create({
        data: {
          type: 'TASK_UPDATED',
          description: `${marker} activity`,
          entityType,
          entityId,
          userId: owner.id,
          organizationId: org.id,
        },
      });
    }
    const notification = await prisma.notification.create({
      data: {
        title: `${marker} notification`,
        message: `${marker} message`,
        type: 'TASK_ASSIGNED',
        userId: member.id,
        organizationId: org.id,
        entityType: 'Task',
        entityId: taskId,
      },
    });
    const inbox = await prisma.projectInbox.create({
      data: { projectId, name: `${marker} inbox`, defaultStatusId: statusId },
    });
    const message = await prisma.inboxMessage.create({
      data: {
        projectInboxId: inbox.id,
        messageId: `${marker}-message`,
        threadId: `${marker}-thread`,
        subject: `${marker} subject`,
        fromEmail: `${marker}@example.com`,
        headers: {},
        emailDate: new Date(),
      } as any,
    });
    return {
      marker,
      projectId,
      projectSlug: project.slug,
      memberId: member.id,
      ids: {
        projectId,
        taskId,
        sprintId: sprint.id,
        secondTaskId: second.id,
        projectMemberId: projectMember.id,
        labelId: label.id,
        commentId: comment.id,
        attachmentId: attachment.id,
        timeEntryId: timeEntry.id,
        watcherId: watcher.id,
        dependencyId: dependency.id,
        ruleId: rule.id,
        notificationId: notification.id,
        messageId: message.id,
        memberId: member.id,
      },
      slugs: [project.slug, task.slug, String(sprint.slug)],
    };
  }

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideGuard(PublicRateLimitGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleFixture.createNestApplication();
    app.useLogger(false);
    await app.listen(0, '127.0.0.1');
    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);

    owner = await makeUser('owner');
    workspaceMember = await makeUser('colleague');
    organizationViewer = await makeUser('viewer');
    const tag = uid();
    org = await prisma.organization.create({
      data: { name: `Org ${tag}`, slug: `org-${tag}`, ownerId: owner.id },
    });
    workspace = await prisma.workspace.create({
      data: { name: `Ws ${tag}`, slug: `ws-${tag}`, organizationId: org.id },
    });
    await prisma.organizationMember.createMany({
      data: [
        { userId: owner.id, organizationId: org.id, role: Role.OWNER },
        { userId: workspaceMember.id, organizationId: org.id, role: Role.MEMBER },
        { userId: organizationViewer.id, organizationId: org.id, role: Role.VIEWER },
      ],
    });
    await prisma.workspaceMember.createMany({
      data: [
        { userId: owner.id, workspaceId: workspace.id, role: Role.OWNER },
        { userId: workspaceMember.id, workspaceId: workspace.id, role: Role.MEMBER },
      ],
    });
    const workflow = await prisma.workflow.create({
      data: { name: 'Flow', organizationId: org.id, isDefault: true },
    });
    const status = await prisma.taskStatus.create({
      data: {
        name: 'To Do',
        color: '#111111',
        position: 1,
        workflowId: workflow.id,
        category: 'TODO',
      },
    });
    hidden = await seedProject(ProjectVisibility.PRIVATE, status.id, workflow.id);
    internal = await seedProject(ProjectVisibility.INTERNAL, status.id, workflow.id);
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  const getRoutes = (): string[] => {
    const instance = app.getHttpAdapter().getInstance() as any;
    const stack: any[] = (instance.router ?? instance._router).stack;
    const paths = stack
      .filter((layer) => layer.route?.methods?.get)
      .map((layer) => String(layer.route.path));
    return [...new Set(paths)].filter((path) => !/queues|oidc|\*/.test(path));
  };

  /** Every sensible value for a path parameter, given its name. */
  const valuesFor = (name: string, target: Seeded, reader: User): string[] => {
    const byName: Record<string, string[]> = {
      organizationId: [org.id],
      orgId: [org.id],
      workspaceId: [workspace.id],
      workspaceSlug: [workspace.slug],
      userId: [target.memberId, reader.id, owner.id],
      entityType: ['project', 'workspace', 'organization'],
      entityId: [target.projectId, workspace.id, org.id],
      slug: [...target.slugs, workspace.slug, org.slug],
      projectSlug: [target.projectSlug],
      sprintSlug: [target.slugs[2]],
      key: target.slugs,
      type: ['TASK_ASSIGNED'],
      filename: [`${target.marker}.txt`],
      folder: ['tasks'],
      token: ['none'],
    };
    return (
      byName[name] ??
      (target.ids[name] ? [target.ids[name]] : [...Object.values(target.ids), org.id, workspace.id])
    );
  };

  const expand = (path: string, target: Seeded, reader: User): string[] => {
    const match = /:([A-Za-z]+)/.exec(path);
    if (!match) return [path];
    return valuesFor(match[1], target, reader).flatMap((value) =>
      expand(path.replace(match[0], encodeURIComponent(value)), target, reader),
    );
  };

  async function sweep(reader: User, target: Seeded): Promise<string[]> {
    const { projectId } = target;
    const { taskId, sprintId } = target.ids;
    const scope = { organizationId: org.id };
    const queries: Record<string, string>[] = [
      {},
      scope,
      { ...scope, workspaceId: workspace.id },
      { ...scope, projectId },
      { ...scope, projectId, workspaceId: workspace.id, sprintId },
      { ...scope, search: target.marker, q: target.marker, query: target.marker },
      { ...scope, parentTaskId: taskId },
      { workspaceId: workspace.id },
      { projectId },
      { projectIds: projectId },
      { taskId },
      { sprintId },
      { userId: target.memberId },
      { slug: target.projectSlug },
      { slug: org.slug },
      { slug: workspace.slug },
      { ...scope, types: 'all', groupBy: 'status', page: '1', limit: '50' },
    ];
    const bearer = `Bearer ${jwt.sign({ sub: reader.id, email: reader.email, role: reader.role })}`;
    const found = new Set<string>();
    const secrets = [target.marker, ...Object.values(target.ids)];
    const inspect = (route: string, sent: string, status: number, text: string) => {
      if (status >= 300) return;
      // An id or name the request itself carried may simply be repeated back.
      const seen = secrets.filter((s) => text.includes(s) && !sent.includes(s));
      const named = text.split(target.marker).length - 1;
      const echoed = sent.includes(target.marker) && named > 1;
      if (seen.length || echoed) found.add(route);
    };

    const calls: (() => Promise<void>)[] = [];
    for (const route of getRoutes()) {
      for (const path of expand(route, target, reader)) {
        for (const query of path === route ? queries : [{}, scope]) {
          calls.push(async () => {
            const res = await request(app.getHttpServer())
              .get(path)
              .query(query)
              .set('Authorization', bearer);
            const sent = `${path} ${JSON.stringify(query)}`;
            inspect(`GET ${route}`, sent, res.status, res.text ?? '');
          });
        }
      }
    }
    for (const route of ['/api/search/global', '/api/search/advanced']) {
      for (const extra of [{}, scope, { workspaceId: workspace.id }, { projectId }]) {
        const body = { query: target.marker.slice(0, 8), entityType: 'all', ...extra };
        calls.push(async () => {
          const res = await request(app.getHttpServer())
            .post(route)
            .set('Authorization', bearer)
            .send(body);
          inspect(`POST ${route}`, JSON.stringify(body), res.status, res.text ?? '');
        });
      }
    }
    while (calls.length) await Promise.all(calls.splice(0, 20).map((call) => call()));
    return [...found].sort();
  }

  // The lists that once answered with projects the reader could not open.
  const LISTS = [
    'GET /api/organizations/universal-search',
    'GET /api/project-members',
    'GET /api/project-members/workspace/:workspaceId',
    'GET /api/task-dependencies',
  ];

  it('reaches the seeded data as the owner, so the sweep would notice a leak', async () => {
    const found = await sweep(owner, hidden);
    expect(found).toEqual(expect.arrayContaining(LISTS));
    expect(found.length).toBeGreaterThan(60);
  }, 300_000);

  it('shows a workspace member an internal project of the workspace', async () => {
    expect(await sweep(workspaceMember, internal)).toEqual(expect.arrayContaining(LISTS));
  }, 300_000);

  it('shows a workspace member nothing of a private project', async () => {
    expect(await sweep(workspaceMember, hidden)).toEqual([]);
  }, 300_000);

  it('shows an organization viewer nothing of a private project', async () => {
    expect(await sweep(organizationViewer, hidden)).toEqual([]);
  }, 300_000);

  it('shows an organization viewer nothing of an internal project of a workspace they are not in', async () => {
    expect(await sweep(organizationViewer, internal)).toEqual([]);
  }, 300_000);

  it('does not name a private task at the other end of a visible dependency', async () => {
    const link = (dependentTaskId: string, blockingTaskId: string) =>
      prisma.taskDependency.create({ data: { dependentTaskId, blockingTaskId } });
    await link(internal.ids.taskId, hidden.ids.taskId);
    await link(hidden.ids.secondTaskId, internal.ids.taskId);
    const read = (user: User, path: string) =>
      request(app.getHttpServer())
        .get(`/api/task-dependencies${path}`)
        .set(
          'Authorization',
          `Bearer ${jwt.sign({ sub: user.id, email: user.email, role: user.role })}`,
        )
        .expect(200);
    const task = `/task/${internal.ids.taskId}`;
    for (const path of ['', task, `${task}/blocked`]) {
      expect((await read(workspaceMember, path)).text).not.toContain(hidden.marker);
      expect((await read(owner, path)).text).toContain(hidden.marker);
    }
  });

  it('shows a super admin dependencies of projects they are not a member of', async () => {
    const admin = await prisma.user.update({
      where: { id: (await makeUser('admin')).id },
      data: { role: Role.SUPER_ADMIN },
    });
    const bearer = `Bearer ${jwt.sign({ sub: admin.id, email: admin.email, role: admin.role })}`;
    const read = (path: string) =>
      request(app.getHttpServer())
        .get(`/api/task-dependencies${path}`)
        .set('Authorization', bearer)
        .expect(200);
    expect((await read('')).text).toContain(hidden.ids.taskId);
    const ofTask = await read(`/task/${hidden.ids.taskId}`);
    expect(ofTask.body.dependsOn.map((row) => row.blockingTaskId)).toContain(
      hidden.ids.secondTaskId,
    );
    const blocked = await read(`/task/${hidden.ids.secondTaskId}/blocked`);
    expect(blocked.body.map((row) => row.dependentTaskId)).toContain(hidden.ids.taskId);
  });
});
