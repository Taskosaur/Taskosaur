import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, HttpStatus } from '@nestjs/common';
import * as request from 'supertest';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/prisma/prisma.service';
import { JwtService } from '@nestjs/jwt';
import { Role, ProjectStatus, ProjectPriority, ProjectVisibility } from '@prisma/client';

/**
 * The create endpoints checked the container an object was going into. The
 * matching update endpoints checked only the object in the URL and then wrote
 * the container id from the request body unchanged.
 *
 * Every one of these DTOs is PartialType(Create*Dto), so it carries the same
 * container ids as the create DTO and the global ValidationPipe accepts them as
 * declared fields. So a user could re-parent their own task, project, workspace
 * or status into another organization: PATCH /tasks/:id took projectId,
 * PATCH /projects/:id took workspaceId and workflowId, PATCH /workspaces/:id
 * took organizationId, and PATCH /task-statuses/:id took workflowId.
 *
 * parentTaskId was the read side. It was resolved by slug across every
 * organization and the response echoed the parent's title, so guessing a slug
 * such as AR-1 read other tenants' task titles. Slugs are not secret: the
 * default prefix comes from the initials of the project name and the counter
 * starts at 1.
 *
 * Each refusal below is paired with a positive control, because the fix has to
 * leave same-organization moves working.
 */
describe('Update endpoints reject foreign container ids (e2e)', () => {
  jest.setTimeout(60000);

  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;

  const stamp = `${Date.now()}`;
  const rnd = () => Math.random().toString(36).slice(2, 8);
  const createdUserIds: string[] = [];

  const VICTIM_TASK_TITLE = `Acquire Initech for 40M ${stamp}`;
  let victimTaskSlug: string;

  let victimToken: string;
  let attackerToken: string;
  let victimOrgId: string;
  let victimWorkspaceId: string;
  let victimWorkflowId: string;
  let victimProjectId: string;

  let attackerOrgId: string;
  let attackerWorkspaceId: string;
  let attackerWorkflowId: string;
  let attackerProjectId: string;
  let attackerSecondProjectId: string;
  let attackerStatusId: string;
  let attackerTaskId: string;
  let attackerSiblingTaskSlug: string;

  const mkUser = async (label: string) => {
    const user = await prisma.user.create({
      data: {
        email: `fci-${label}-${stamp}-${rnd()}@example.com`,
        password: 'x',
        firstName: 'Fci',
        lastName: label,
        role: Role.MEMBER,
      },
    });
    createdUserIds.push(user.id);
    return user;
  };

  const mkTenant = async (label: string, prefix: string) => {
    const owner = await mkUser(label);
    const org = await prisma.organization.create({
      data: {
        name: `Fci ${label} ${stamp}`,
        slug: `fci-${label}-${stamp}-${rnd()}`,
        ownerId: owner.id,
      },
    });
    await prisma.organizationMember.create({
      data: { userId: owner.id, organizationId: org.id, role: Role.OWNER },
    });
    const workflow = await prisma.workflow.create({
      data: { name: `Fci Flow ${label} ${stamp}`, organizationId: org.id, isDefault: true },
    });
    const status = await prisma.taskStatus.create({
      data: {
        name: 'To Do',
        color: '#ff0000',
        position: 1,
        workflowId: workflow.id,
        category: 'TODO',
      },
    });
    const workspace = await prisma.workspace.create({
      data: {
        name: `Fci Ws ${label} ${stamp}`,
        slug: `fci-ws-${label}-${stamp}-${rnd()}`,
        organizationId: org.id,
      },
    });
    const mkProject = async (name: string) =>
      prisma.project.create({
        data: {
          name,
          slug: `fci-proj-${label}-${rnd()}-${stamp}`,
          workspaceId: workspace.id,
          status: ProjectStatus.PLANNING,
          priority: ProjectPriority.MEDIUM,
          visibility: ProjectVisibility.PRIVATE,
          createdBy: owner.id,
          workflowId: workflow.id,
          color: '#000000',
        },
      });
    const project = await mkProject(`${label} Primary`);
    const secondProject = await mkProject(`${label} Secondary`);

    // The workspace and project update routes carry @Scope(...) + @Roles(...),
    // which RolesGuard resolves against that scope, so the owner needs the
    // membership rows the application itself creates on those paths.
    await prisma.workspaceMember.create({
      data: { userId: owner.id, workspaceId: workspace.id, role: Role.OWNER },
    });
    await prisma.projectMember.createMany({
      data: [
        { userId: owner.id, projectId: project.id, role: Role.OWNER },
        { userId: owner.id, projectId: secondProject.id, role: Role.OWNER },
      ],
    });

    const mkTask = async (title: string, number: number) =>
      prisma.task.create({
        data: {
          title,
          projectId: project.id,
          statusId: status.id,
          createdBy: owner.id,
          taskNumber: number,
          slug: `${prefix}-${number}-${stamp}-${rnd()}`,
        },
      });

    return { owner, org, workflow, status, workspace, project, secondProject, mkTask };
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);
  });

  beforeEach(async () => {
    const victim = await mkTenant('victim', 'AR');
    const attacker = await mkTenant('attacker', 'MAL');

    const token = (u: { id: string; email: string }) =>
      jwt.sign({ sub: u.id, email: u.email, role: Role.MEMBER });
    victimToken = token(victim.owner);
    attackerToken = token(attacker.owner);

    victimOrgId = victim.org.id;
    victimWorkspaceId = victim.workspace.id;
    victimWorkflowId = victim.workflow.id;
    victimProjectId = victim.project.id;
    victimTaskSlug = (await victim.mkTask(VICTIM_TASK_TITLE, 1)).slug;

    attackerOrgId = attacker.org.id;
    attackerWorkspaceId = attacker.workspace.id;
    attackerWorkflowId = attacker.workflow.id;
    attackerProjectId = attacker.project.id;
    attackerSecondProjectId = attacker.secondProject.id;
    attackerStatusId = attacker.status.id;
    attackerTaskId = (await attacker.mkTask('Attacker task', 1)).id;
    attackerSiblingTaskSlug = (await attacker.mkTask('Attacker sibling task', 2)).slug;
  });

  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { ownerId: { in: createdUserIds } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    await app.close();
  });

  const refused = (status: number) =>
    status === HttpStatus.FORBIDDEN ||
    status === HttpStatus.NOT_FOUND ||
    status === HttpStatus.BAD_REQUEST;

  describe('the write primitives', () => {
    it('does not move a task into another organization’s project', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/api/tasks/${attackerTaskId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({ projectId: victimProjectId });

      expect(refused(res.status)).toBe(true);

      const after = await prisma.task.findUnique({ where: { id: attackerTaskId } });
      expect(after?.projectId).toBe(attackerProjectId);
    });

    it('does not move a project into another organization’s workspace', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/api/projects/${attackerProjectId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({ workspaceId: victimWorkspaceId });

      expect(refused(res.status)).toBe(true);

      const after = await prisma.project.findUnique({ where: { id: attackerProjectId } });
      expect(after?.workspaceId).toBe(attackerWorkspaceId);
    });

    it('does not point a project at another organization’s workflow', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/api/projects/${attackerProjectId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({ workflowId: victimWorkflowId });

      expect(refused(res.status)).toBe(true);

      const after = await prisma.project.findUnique({ where: { id: attackerProjectId } });
      expect(after?.workflowId).toBe(attackerWorkflowId);
    });

    it('does not re-parent a workspace under another organization', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/api/workspaces/${attackerWorkspaceId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({ organizationId: victimOrgId });

      expect(refused(res.status)).toBe(true);

      const after = await prisma.workspace.findUnique({ where: { id: attackerWorkspaceId } });
      expect(after?.organizationId).toBe(attackerOrgId);
    });

    it('does not smuggle organizationId through a parent-workspace change', async () => {
      // workspaces.update branches on whether parentWorkspaceId is changing,
      // and both branches spread the DTO into the write. A guard in only one
      // of them leaves the other open, so the parent-changing branch is
      // exercised here too.
      const sibling = await prisma.workspace.create({
        data: {
          name: `Fci sibling ${stamp}`,
          slug: `fci-sib-${stamp}-${rnd()}`,
          organizationId: attackerOrgId,
        },
      });

      const res = await request(app.getHttpServer())
        .patch(`/api/workspaces/${attackerWorkspaceId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({ parentWorkspaceId: sibling.id, organizationId: victimOrgId });

      expect(refused(res.status)).toBe(true);

      const after = await prisma.workspace.findUnique({ where: { id: attackerWorkspaceId } });
      expect(after?.organizationId).toBe(attackerOrgId);
    });

    it('does not move a task status onto another organization’s workflow', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/api/task-statuses/${attackerStatusId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({ workflowId: victimWorkflowId });

      expect(refused(res.status)).toBe(true);

      const after = await prisma.taskStatus.findUnique({ where: { id: attackerStatusId } });
      expect(after?.workflowId).toBe(attackerWorkflowId);
    });
  });

  describe('the read primitive: parentTaskId by slug', () => {
    it('does not attach a foreign task as a parent, nor echo its title, on update', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/api/tasks/${attackerTaskId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({ parentTaskId: victimTaskSlug });

      expect(refused(res.status)).toBe(true);
      expect(JSON.stringify(res.body)).not.toContain(VICTIM_TASK_TITLE);

      const after = await prisma.task.findUnique({ where: { id: attackerTaskId } });
      expect(after?.parentTaskId).toBeNull();
    });

    it('does not resolve a foreign slug on create either', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/tasks')
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({
          title: 'Subtask of someone else',
          projectId: attackerProjectId,
          statusId: attackerStatusId,
          parentTaskId: victimTaskSlug,
        });

      expect(refused(res.status)).toBe(true);
      expect(JSON.stringify(res.body)).not.toContain(VICTIM_TASK_TITLE);
    });

    it('does not accept a foreign task uuid as a parent', async () => {
      const victimTask = await prisma.task.findFirst({ where: { slug: victimTaskSlug } });
      const res = await request(app.getHttpServer())
        .patch(`/api/tasks/${attackerTaskId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({ parentTaskId: victimTask!.id });

      expect(refused(res.status)).toBe(true);
      expect(JSON.stringify(res.body)).not.toContain(VICTIM_TASK_TITLE);
    });
  });

  describe('legitimate same-organization work still goes through', () => {
    it('moves a task between the caller’s own projects', async () => {
      await request(app.getHttpServer())
        .patch(`/api/tasks/${attackerTaskId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({ projectId: attackerSecondProjectId })
        .expect(HttpStatus.OK);

      const after = await prisma.task.findUnique({ where: { id: attackerTaskId } });
      expect(after?.projectId).toBe(attackerSecondProjectId);
    });

    it('attaches a sibling task in the same project as a parent', async () => {
      await request(app.getHttpServer())
        .patch(`/api/tasks/${attackerTaskId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({ parentTaskId: attackerSiblingTaskSlug })
        .expect(HttpStatus.OK);

      const sibling = await prisma.task.findFirst({ where: { slug: attackerSiblingTaskSlug } });
      const after = await prisma.task.findUnique({ where: { id: attackerTaskId } });
      expect(after?.parentTaskId).toBe(sibling!.id);
    });

    it('accepts an unchanged workspaceId and workflowId on a project', async () => {
      await request(app.getHttpServer())
        .patch(`/api/projects/${attackerProjectId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({
          name: 'Renamed by its owner',
          workspaceId: attackerWorkspaceId,
          workflowId: attackerWorkflowId,
        })
        .expect(HttpStatus.OK);

      const after = await prisma.project.findUnique({ where: { id: attackerProjectId } });
      expect(after?.name).toBe('Renamed by its owner');
    });

    it('accepts an unchanged organizationId on a workspace', async () => {
      // Clients built on these DTOs echo the whole object back, so an
      // unchanged container id must not be treated as an attempt to move.
      await request(app.getHttpServer())
        .patch(`/api/workspaces/${attackerWorkspaceId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({ name: 'Renamed workspace', organizationId: attackerOrgId })
        .expect(HttpStatus.OK);

      const after = await prisma.workspace.findUnique({ where: { id: attackerWorkspaceId } });
      expect(after?.name).toBe('Renamed workspace');
      expect(after?.organizationId).toBe(attackerOrgId);
    });

    it('accepts an unchanged workflowId on a task status', async () => {
      await request(app.getHttpServer())
        .patch(`/api/task-statuses/${attackerStatusId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({ name: 'Renamed status', workflowId: attackerWorkflowId })
        .expect(HttpStatus.OK);

      const after = await prisma.taskStatus.findUnique({ where: { id: attackerStatusId } });
      expect(after?.name).toBe('Renamed status');
    });

    it('leaves the victim able to use its own slug as a parent', async () => {
      const second = await prisma.task.findFirst({
        where: { projectId: victimProjectId, slug: { not: victimTaskSlug } },
      });
      expect(second).toBeNull();

      const victimTask = await prisma.task.findFirst({ where: { slug: victimTaskSlug } });
      const res = await request(app.getHttpServer())
        .get(`/api/tasks/${victimTask!.id}`)
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);

      expect(res.body.title).toBe(VICTIM_TASK_TITLE);
    });
  });
});
