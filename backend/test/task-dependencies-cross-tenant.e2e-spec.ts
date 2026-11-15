import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, HttpStatus } from '@nestjs/common';
import * as request from 'supertest';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/prisma/prisma.service';
import { JwtService } from '@nestjs/jwt';
import {
  Role,
  ProjectStatus,
  ProjectPriority,
  ProjectVisibility,
  DependencyType,
} from '@prisma/client';

/**
 * The task-dependencies module performed no authorization at all.
 *
 * Its controller carried only JwtAuthGuard, which authenticates without
 * authorizing, and not one handler passed the caller down. The service then
 * resolved tasks and dependencies by id alone, so any authenticated user could
 * read, create, retarget and delete the dependencies of any organization on the
 * instance. `GET /task-dependencies` with no parameters returned every row on
 * the instance, each including the creator's email address, and `createdBy`
 * came from the request body, so the attribution was the caller's to choose.
 *
 * The sibling task-comments module already enforced membership on every
 * operation, which is why this counted as drift rather than a design decision.
 *
 * Attacker here owns AttackerCorp and has no membership in VictimCorp. Victim
 * requests are kept alongside as positive controls, so a fix that simply denies
 * everyone cannot pass this spec.
 */
describe('Task dependencies are scoped to the caller (e2e)', () => {
  jest.setTimeout(60000);

  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;

  const stamp = `${Date.now()}`;
  const rnd = () => Math.random().toString(36).slice(2, 8);
  const createdUserIds: string[] = [];

  let victimToken: string;
  let attackerToken: string;
  let victimProjectId: string;
  let attackerProjectId: string;
  let victimTaskOneId: string;
  let victimTaskTwoId: string;
  let victimTaskThreeId: string;
  let victimDependencyId: string;
  let attackerUserId: string;

  const mkUser = async (label: string) => {
    const user = await prisma.user.create({
      data: {
        email: `tdep-${label}-${stamp}-${rnd()}@example.com`,
        password: 'x',
        firstName: 'TDep',
        lastName: label,
        role: Role.MEMBER,
      },
    });
    createdUserIds.push(user.id);
    return user;
  };

  // Builds an organization with a workspace, project and three tasks, owned by
  // a fresh account that is also its only member.
  const mkTenant = async (label: string) => {
    const owner = await mkUser(label);

    const org = await prisma.organization.create({
      data: {
        name: `TDep ${label} ${stamp}`,
        slug: `tdep-${label}-${stamp}-${rnd()}`,
        ownerId: owner.id,
      },
    });
    await prisma.organizationMember.create({
      data: { userId: owner.id, organizationId: org.id, role: Role.OWNER },
    });

    const workflow = await prisma.workflow.create({
      data: { name: `TDep Flow ${label} ${stamp}`, organizationId: org.id, isDefault: true },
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
        name: `TDep Ws ${label} ${stamp}`,
        slug: `tdep-ws-${label}-${stamp}-${rnd()}`,
        organizationId: org.id,
      },
    });
    const project = await prisma.project.create({
      data: {
        name: `TDep Project ${label}`,
        slug: `tdep-proj-${label}-${stamp}-${rnd()}`,
        workspaceId: workspace.id,
        status: ProjectStatus.PLANNING,
        priority: ProjectPriority.MEDIUM,
        // PRIVATE: this spec is about tenant isolation, not about what a
        // deliberately public project chooses to publish.
        visibility: ProjectVisibility.PRIVATE,
        createdBy: owner.id,
        workflowId: workflow.id,
        color: '#000000',
      },
    });

    const tasks: { id: string }[] = [];
    for (let i = 1; i <= 3; i++) {
      tasks.push(
        await prisma.task.create({
          data: {
            title: `${label} confidential task ${i}`,
            projectId: project.id,
            statusId: status.id,
            createdBy: owner.id,
            taskNumber: i,
            slug: `TDEP-${label}-${i}-${stamp}-${rnd()}`,
          },
        }),
      );
    }

    return { owner, org, project, tasks };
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
    const victim = await mkTenant('victim');
    const attacker = await mkTenant('attacker');

    const token = (u: { id: string; email: string }) =>
      jwt.sign({ sub: u.id, email: u.email, role: Role.MEMBER });
    victimToken = token(victim.owner);
    attackerToken = token(attacker.owner);
    attackerUserId = attacker.owner.id;
    victimProjectId = victim.project.id;
    attackerProjectId = attacker.project.id;
    victimTaskOneId = victim.tasks[0].id;
    victimTaskTwoId = victim.tasks[1].id;
    victimTaskThreeId = victim.tasks[2].id;

    const dependency = await prisma.taskDependency.create({
      data: {
        dependentTaskId: victimTaskOneId,
        blockingTaskId: victimTaskTwoId,
        type: DependencyType.BLOCKS,
        createdBy: victim.owner.id,
      },
    });
    victimDependencyId = dependency.id;
  });

  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { ownerId: { in: createdUserIds } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    await app.close();
  });

  const dependencyStillThere = async () =>
    (await prisma.taskDependency.count({ where: { id: victimDependencyId } })) === 1;

  describe('an attacker from another organization', () => {
    it('does not see the victim row in the unscoped list', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/task-dependencies')
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.OK);

      const ids = (res.body as { id: string }[]).map((d) => d.id);
      expect(ids).not.toContain(victimDependencyId);

      // Nor the victim's task titles or the creator's email address anywhere in
      // the payload, whatever shape it arrives in.
      const body = JSON.stringify(res.body);
      expect(body).not.toMatch(/victim confidential task/i);
      expect(body).not.toMatch(/tdep-victim-/);
    });

    it('cannot read the dependency by id', async () => {
      await request(app.getHttpServer())
        .get(`/api/task-dependencies/${victimDependencyId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.FORBIDDEN);
    });

    it('cannot delete the dependency by id', async () => {
      await request(app.getHttpServer())
        .delete(`/api/task-dependencies/${victimDependencyId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.FORBIDDEN);

      expect(await dependencyStillThere()).toBe(true);
    });

    it('cannot delete the dependency by its two task ids', async () => {
      await request(app.getHttpServer())
        .delete(`/api/task-dependencies/tasks/${victimTaskOneId}/${victimTaskTwoId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.FORBIDDEN);

      expect(await dependencyStillThere()).toBe(true);
    });

    it('cannot retarget the dependency', async () => {
      await request(app.getHttpServer())
        .patch(`/api/task-dependencies/${victimDependencyId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({ blockingTaskId: victimTaskThreeId })
        .expect(HttpStatus.FORBIDDEN);

      const after = await prisma.taskDependency.findUnique({ where: { id: victimDependencyId } });
      expect(after?.blockingTaskId).toBe(victimTaskTwoId);
    });

    it('cannot create a dependency between the victim tasks', async () => {
      await request(app.getHttpServer())
        .post('/api/task-dependencies')
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({
          dependentTaskId: victimTaskTwoId,
          blockingTaskId: victimTaskThreeId,
          createdBy: attackerUserId,
          type: DependencyType.BLOCKS,
        })
        .expect(HttpStatus.FORBIDDEN);

      expect(
        await prisma.taskDependency.count({
          where: { dependentTaskId: victimTaskTwoId, blockingTaskId: victimTaskThreeId },
        }),
      ).toBe(0);
    });

    it('cannot attach one of its own tasks to a victim task', async () => {
      const ownTask = await prisma.task.findFirst({ where: { projectId: attackerProjectId } });
      await request(app.getHttpServer())
        .post('/api/task-dependencies')
        .set('Authorization', `Bearer ${attackerToken}`)
        .send({
          dependentTaskId: ownTask!.id,
          blockingTaskId: victimTaskThreeId,
          createdBy: attackerUserId,
        })
        .expect(HttpStatus.FORBIDDEN);

      expect(
        await prisma.taskDependency.count({ where: { blockingTaskId: victimTaskThreeId } }),
      ).toBe(0);
    });

    it('cannot read a victim task dependency graph', async () => {
      await request(app.getHttpServer())
        .get(`/api/task-dependencies/task/${victimTaskOneId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.FORBIDDEN);
    });

    it('cannot read what a victim task blocks', async () => {
      await request(app.getHttpServer())
        .get(`/api/task-dependencies/task/${victimTaskTwoId}/blocked`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.FORBIDDEN);
    });

    it('cannot filter the list by the victim project id', async () => {
      await request(app.getHttpServer())
        .get(`/api/task-dependencies?projectId=${victimProjectId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.FORBIDDEN);
    });

    it('cannot read victim project dependency statistics', async () => {
      await request(app.getHttpServer())
        .get(`/api/task-dependencies/stats?projectId=${victimProjectId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.FORBIDDEN);
    });
  });

  describe('the victim, who should be unaffected', () => {
    it('still reads its own dependency by id', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/task-dependencies/${victimDependencyId}`)
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);

      expect(res.body.id).toBe(victimDependencyId);
    });

    it('still sees its own row in the unscoped list', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/task-dependencies')
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);

      expect((res.body as { id: string }[]).map((d) => d.id)).toContain(victimDependencyId);
    });

    it('still reads its own task dependency graph', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/task-dependencies/task/${victimTaskOneId}`)
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);

      expect(res.body.dependsOn).toHaveLength(1);
    });

    it('still filters by its own project and reads its statistics', async () => {
      await request(app.getHttpServer())
        .get(`/api/task-dependencies?projectId=${victimProjectId}`)
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);

      const stats = await request(app.getHttpServer())
        .get(`/api/task-dependencies/stats?projectId=${victimProjectId}`)
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);

      expect(stats.body.totalDependencies).toBe(1);
    });

    it('still creates and deletes a dependency of its own', async () => {
      const created = await request(app.getHttpServer())
        .post('/api/task-dependencies')
        .set('Authorization', `Bearer ${victimToken}`)
        .send({
          dependentTaskId: victimTaskTwoId,
          blockingTaskId: victimTaskThreeId,
          createdBy: attackerUserId,
        })
        .expect(HttpStatus.CREATED);

      await request(app.getHttpServer())
        .delete(`/api/task-dependencies/${created.body.id}`)
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.NO_CONTENT);
    });

    it('is recorded as the creator even when the body names someone else', async () => {
      // createdBy used to be written straight from the request body.
      const created = await request(app.getHttpServer())
        .post('/api/task-dependencies')
        .set('Authorization', `Bearer ${victimToken}`)
        .send({
          dependentTaskId: victimTaskThreeId,
          blockingTaskId: victimTaskOneId,
          createdBy: attackerUserId,
        })
        .expect(HttpStatus.CREATED);

      const row = await prisma.taskDependency.findUnique({ where: { id: created.body.id } });
      expect(row?.createdBy).not.toBe(attackerUserId);
    });
  });
});
