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
  ActivityType,
} from '@prisma/client';

/**
 * The activity-log and gantt controllers authenticated and stopped there.
 *
 * Both carried JwtAuthGuard with no RolesGuard, @Scope or @Roles, and their
 * services queried by the id from the URL with no caller argument. So any
 * registered user who held an organization, project, task or sprint id read
 * that tenant's task titles, the description text kept in the old and new
 * values of an edit, comment content, project names, and the names, emails and
 * ids of the people involved. The guarded siblings holding the same data
 * refuse the same caller, which is what makes this a missing check.
 *
 * Two of the four routes could not simply take the existing scope guard. A
 * task and a sprint are not scopes RolesGuard resolves, and a bare @Roles on
 * them would fall through to a global-role comparison that any MEMBER
 * satisfies, so both are authorized in the service against the task or the
 * sprint's project. Those two are the interesting cases below.
 */
describe('Activity log and gantt are scoped to the caller (e2e)', () => {
  jest.setTimeout(60000);

  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;

  const stamp = `${Date.now()}`;
  const rnd = () => Math.random().toString(36).slice(2, 8);
  const createdUserIds: string[] = [];

  const SECRET_TITLE = `Confidential acquisition plan ${stamp}`;
  const SECRET_DESCRIPTION = `secret details ${stamp}`;

  let victimToken: string;
  let attackerToken: string;
  let victimOrgId: string;
  let victimProjectId: string;
  let victimTaskId: string;
  let victimSprintId: string;

  const mkUser = async (label: string) => {
    const user = await prisma.user.create({
      data: {
        email: `agl-${label}-${stamp}-${rnd()}@example.com`,
        password: 'x',
        firstName: 'Agl',
        lastName: label,
        role: Role.MEMBER,
      },
    });
    createdUserIds.push(user.id);
    return user;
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
    const victim = await mkUser('victim');
    const attacker = await mkUser('attacker');

    const token = (u: { id: string; email: string }) =>
      jwt.sign({ sub: u.id, email: u.email, role: Role.MEMBER });
    victimToken = token(victim);
    attackerToken = token(attacker);

    const org = await prisma.organization.create({
      data: {
        name: `Agl Victim ${stamp}`,
        slug: `agl-victim-${stamp}-${rnd()}`,
        ownerId: victim.id,
      },
    });
    victimOrgId = org.id;
    await prisma.organizationMember.create({
      data: { userId: victim.id, organizationId: org.id, role: Role.OWNER },
    });

    const workflow = await prisma.workflow.create({
      data: { name: `Agl Flow ${stamp}`, organizationId: org.id, isDefault: true },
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
        name: `Agl Ws ${stamp}`,
        slug: `agl-ws-${stamp}-${rnd()}`,
        organizationId: org.id,
      },
    });
    const project = await prisma.project.create({
      data: {
        name: 'Acquisition Roadmap',
        slug: `agl-proj-${stamp}-${rnd()}`,
        workspaceId: workspace.id,
        status: ProjectStatus.PLANNING,
        priority: ProjectPriority.MEDIUM,
        visibility: ProjectVisibility.PRIVATE,
        createdBy: victim.id,
        workflowId: workflow.id,
        color: '#000000',
      },
    });
    victimProjectId = project.id;
    await prisma.projectMember.create({
      data: { userId: victim.id, projectId: project.id, role: Role.OWNER },
    });

    const sprint = await prisma.sprint.create({
      data: {
        name: `Agl Sprint ${stamp}`,
        projectId: project.id,
        startDate: new Date(),
        endDate: new Date(Date.now() + 7 * 24 * 3600 * 1000),
      },
    });
    victimSprintId = sprint.id;

    const task = await prisma.task.create({
      data: {
        title: SECRET_TITLE,
        description: SECRET_DESCRIPTION,
        projectId: project.id,
        statusId: status.id,
        createdBy: victim.id,
        taskNumber: 1,
        slug: `AGL-1-${stamp}-${rnd()}`,
        sprintId: sprint.id,
      },
    });
    victimTaskId = task.id;

    // The edit history is the part that carries the description text.
    await prisma.activityLog.create({
      data: {
        type: ActivityType.TASK_UPDATED,
        description: 'Task updated',
        entityType: 'Task',
        entityId: task.id,
        userId: victim.id,
        organizationId: org.id,
        oldValue: { title: SECRET_TITLE, description: SECRET_DESCRIPTION },
        newValue: { title: SECRET_TITLE, description: 'changed' },
      },
    });

    // The attacker is a normal user of the instance with nothing of the
    // victim's, which is the precondition in the report.
    const attackerOrg = await prisma.organization.create({
      data: {
        name: `Agl Attacker ${stamp}`,
        slug: `agl-attacker-${stamp}-${rnd()}`,
        ownerId: attacker.id,
      },
    });
    await prisma.organizationMember.create({
      data: { userId: attacker.id, organizationId: attackerOrg.id, role: Role.OWNER },
    });
  });

  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { ownerId: { in: createdUserIds } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    await app.close();
  });

  const leaksNothing = (body: unknown) => {
    const text = JSON.stringify(body ?? {});
    expect(text).not.toContain(SECRET_TITLE);
    expect(text).not.toContain(SECRET_DESCRIPTION);
  };

  describe('a registered user who belongs to nothing of the victim', () => {
    it('cannot read the organization activity feed', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/activity-logs/organization/${victimOrgId}/recent`)
        .set('Authorization', `Bearer ${attackerToken}`);

      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      leaksNothing(res.body);
    });

    it('cannot read the organization activity stats', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/activity-logs/organization/${victimOrgId}/stats`)
        .set('Authorization', `Bearer ${attackerToken}`);

      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      leaksNothing(res.body);
    });

    it('cannot read a task activity history, which carries the description', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/activity-logs/task/${victimTaskId}/activities`)
        .set('Authorization', `Bearer ${attackerToken}`);

      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      leaksNothing(res.body);
    });

    it('cannot read the project gantt data', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/gantt/project/${victimProjectId}`)
        .set('Authorization', `Bearer ${attackerToken}`);

      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      leaksNothing(res.body);
    });

    it('cannot read the project resource allocation', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/gantt/project/${victimProjectId}/resources`)
        .set('Authorization', `Bearer ${attackerToken}`);

      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      leaksNothing(res.body);
    });

    it('cannot read the sprint gantt data', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/gantt/sprint/${victimSprintId}`)
        .set('Authorization', `Bearer ${attackerToken}`);

      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      leaksNothing(res.body);
    });
  });

  describe('the victim, who should be unaffected', () => {
    it('reads its own organization feed and stats', async () => {
      await request(app.getHttpServer())
        .get(`/api/activity-logs/organization/${victimOrgId}/recent`)
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);

      await request(app.getHttpServer())
        .get(`/api/activity-logs/organization/${victimOrgId}/stats`)
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);
    });

    it('reads its own task activity history', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/activity-logs/task/${victimTaskId}/activities`)
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);

      expect(JSON.stringify(res.body)).toContain(SECRET_DESCRIPTION);
    });

    it('reads its own gantt, resources and sprint data', async () => {
      const gantt = await request(app.getHttpServer())
        .get(`/api/gantt/project/${victimProjectId}`)
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);
      expect(JSON.stringify(gantt.body)).toContain(SECRET_TITLE);

      await request(app.getHttpServer())
        .get(`/api/gantt/project/${victimProjectId}/resources`)
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);

      await request(app.getHttpServer())
        .get(`/api/gantt/sprint/${victimSprintId}`)
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);
    });
  });
});
