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
  TriggerType,
  ActionType,
  ScopeType,
  ViewType,
} from '@prisma/client';

/**
 * The automation controller authenticated and stopped there, and its service
 * took ids and filters but never the caller. Any registered user listed every
 * organization's rules with the creators' emails, rewrote, toggled and deleted
 * them, and created rules in another tenant's project with any creator id.
 *
 * The task-ranks reorder route had the same shape: any caller could rank any
 * task in any scope, rebalance another tenant's board, and plant a task's rank
 * row in a scope that does not contain it. The sibling tasks/:id/reorder route
 * looked the task up with access control but never checked canChange, so a
 * VIEWER could reorder.
 */
describe('Automation rules and task ranks are scoped to the caller (e2e)', () => {
  jest.setTimeout(60000);

  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;

  const stamp = `${Date.now()}`;
  const rnd = () => Math.random().toString(36).slice(2, 8);
  const createdUserIds: string[] = [];

  const RULE_NAME = `Victim escalation rule ${stamp}`;

  let victim: { id: string; email: string };
  let attacker: { id: string; email: string };
  let victimToken: string;
  let attackerToken: string;
  let memberToken: string;
  let viewerToken: string;
  let victimOrgId: string;
  let victimProjectId: string;
  let victimTaskId: string;
  let victimRuleId: string;
  let attackerOrgId: string;
  let attackerProjectId: string;
  let attackerTaskId: string;

  const mkUser = async (label: string) => {
    const user = await prisma.user.create({
      data: {
        email: `atr-${label}-${stamp}-${rnd()}@example.com`,
        password: 'x',
        firstName: 'Atr',
        lastName: label,
        role: Role.MEMBER,
      },
    });
    createdUserIds.push(user.id);
    return user;
  };

  const mkTenant = async (owner: { id: string }, label: string) => {
    const org = await prisma.organization.create({
      data: {
        name: `Atr ${label} ${stamp}`,
        slug: `atr-${label}-${stamp}-${rnd()}`,
        ownerId: owner.id,
      },
    });
    await prisma.organizationMember.create({
      data: { userId: owner.id, organizationId: org.id, role: Role.OWNER },
    });
    const workflow = await prisma.workflow.create({
      data: { name: `Atr Flow ${label} ${stamp}`, organizationId: org.id, isDefault: true },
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
        name: `Atr Ws ${label}`,
        slug: `atr-ws-${label}-${stamp}-${rnd()}`,
        organizationId: org.id,
      },
    });
    await prisma.workspaceMember.create({
      data: { userId: owner.id, workspaceId: workspace.id, role: Role.OWNER },
    });
    const project = await prisma.project.create({
      data: {
        name: `Atr Project ${label}`,
        slug: `atr-proj-${label}-${stamp}-${rnd()}`,
        workspaceId: workspace.id,
        status: ProjectStatus.PLANNING,
        priority: ProjectPriority.MEDIUM,
        visibility: ProjectVisibility.PRIVATE,
        createdBy: owner.id,
        workflowId: workflow.id,
        color: '#000000',
      },
    });
    await prisma.projectMember.create({
      data: { userId: owner.id, projectId: project.id, role: Role.OWNER },
    });
    const task = await prisma.task.create({
      data: {
        title: `Atr task ${label}`,
        projectId: project.id,
        statusId: status.id,
        createdBy: owner.id,
        taskNumber: 1,
        slug: `ATR-${label}-${stamp}-${rnd()}`,
      },
    });
    return { org, workspace, project, task };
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
    victim = await mkUser('victim');
    attacker = await mkUser('attacker');
    const member = await mkUser('member');
    const viewer = await mkUser('viewer');

    const token = (u: { id: string; email: string }) =>
      jwt.sign({ sub: u.id, email: u.email, role: Role.MEMBER });
    victimToken = token(victim);
    attackerToken = token(attacker);
    memberToken = token(member);
    viewerToken = token(viewer);

    const v = await mkTenant(victim, 'victim');
    victimOrgId = v.org.id;
    victimProjectId = v.project.id;
    victimTaskId = v.task.id;

    // A plain MEMBER of the victim organization and project, and a VIEWER of
    // the project: insiders without the Manager role.
    await prisma.organizationMember.create({
      data: { userId: member.id, organizationId: v.org.id, role: Role.MEMBER },
    });
    await prisma.workspaceMember.create({
      data: { userId: member.id, workspaceId: v.workspace.id, role: Role.MEMBER },
    });
    await prisma.projectMember.create({
      data: { userId: member.id, projectId: v.project.id, role: Role.MEMBER },
    });
    await prisma.organizationMember.create({
      data: { userId: viewer.id, organizationId: v.org.id, role: Role.VIEWER },
    });
    await prisma.projectMember.create({
      data: { userId: viewer.id, projectId: v.project.id, role: Role.VIEWER },
    });

    const rule = await prisma.automationRule.create({
      data: {
        name: RULE_NAME,
        triggerType: TriggerType.TASK_CREATED,
        actionType: ActionType.ADD_COMMENT,
        actionConfig: { content: 'hi' },
        organizationId: v.org.id,
        workspaceId: v.workspace.id,
        projectId: v.project.id,
        createdBy: victim.id,
      },
    });
    victimRuleId = rule.id;

    const a = await mkTenant(attacker, 'attacker');
    attackerOrgId = a.org.id;
    attackerProjectId = a.project.id;
    attackerTaskId = a.task.id;
  });

  afterAll(async () => {
    await prisma.automationRule.deleteMany({ where: { createdBy: { in: createdUserIds } } });
    await prisma.organization.deleteMany({ where: { ownerId: { in: createdUserIds } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    await app.close();
  });

  const as = (token: string) => ({ Authorization: `Bearer ${token}` });
  const ruleRow = () => prisma.automationRule.findUnique({ where: { id: victimRuleId } });
  const leaksNothing = (body: unknown) => {
    const text = JSON.stringify(body ?? {});
    expect(text).not.toContain(RULE_NAME);
    expect(text).not.toContain(victim.email);
  };

  describe('automation: a registered user who belongs to nothing of the victim', () => {
    it("does not see the victim's rules in an unfiltered list", async () => {
      const res = await request(app.getHttpServer())
        .get('/api/automation/rules')
        .set(as(attackerToken));
      expect(res.status).toBe(HttpStatus.OK);
      leaksNothing(res.body);
    });

    it("cannot list the victim organization's rules by id", async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/automation/rules?organizationId=${victimOrgId}`)
        .set(as(attackerToken));
      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      leaksNothing(res.body);
    });

    it('cannot read a rule', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/automation/rules/${victimRuleId}`)
        .set(as(attackerToken));
      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      leaksNothing(res.body);
    });

    it("cannot read a rule's execution stats", async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/automation/rules/${victimRuleId}/stats`)
        .set(as(attackerToken));
      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      leaksNothing(res.body);
    });

    it('cannot rewrite a rule', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/api/automation/rules/${victimRuleId}`)
        .set(as(attackerToken))
        .send({ name: 'PWNED' });
      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      expect((await ruleRow())?.name).toBe(RULE_NAME);
    });

    it('cannot disable a rule', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/api/automation/rules/${victimRuleId}/toggle`)
        .set(as(attackerToken));
      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      expect((await ruleRow())?.status).toBe('ACTIVE');
    });

    it('cannot delete a rule', async () => {
      const res = await request(app.getHttpServer())
        .delete(`/api/automation/rules/${victimRuleId}`)
        .set(as(attackerToken));
      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      expect(await ruleRow()).not.toBeNull();
    });

    it("cannot create a rule in the victim's project", async () => {
      const res = await request(app.getHttpServer())
        .post('/api/automation/rules')
        .set(as(attackerToken))
        .send({
          name: 'planted',
          triggerType: TriggerType.TASK_CREATED,
          actionType: ActionType.ADD_COMMENT,
          projectId: victimProjectId,
          createdBy: victim.id,
        });
      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      expect(await prisma.automationRule.count({ where: { projectId: victimProjectId } })).toBe(1);
    });

    it('cannot pair its own organization with the victim project', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/automation/rules')
        .set(as(attackerToken))
        .send({
          name: 'planted',
          triggerType: TriggerType.TASK_CREATED,
          actionType: ActionType.ADD_COMMENT,
          organizationId: attackerOrgId,
          projectId: victimProjectId,
        });
      expect(res.status).toBe(HttpStatus.BAD_REQUEST);
      expect(await prisma.automationRule.count({ where: { projectId: victimProjectId } })).toBe(1);
    });

    it('cannot move its own rule into the victim organization', async () => {
      const own = await prisma.automationRule.create({
        data: {
          name: 'own',
          triggerType: TriggerType.TASK_CREATED,
          actionType: ActionType.ADD_COMMENT,
          organizationId: attackerOrgId,
          createdBy: attacker.id,
        },
      });
      const res = await request(app.getHttpServer())
        .patch(`/api/automation/rules/${own.id}`)
        .set(as(attackerToken))
        .send({ projectId: victimProjectId });
      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      const after = await prisma.automationRule.findUnique({ where: { id: own.id } });
      expect(after?.organizationId).toBe(attackerOrgId);
      expect(after?.projectId).toBeNull();
    });

    it('cannot create a rule with no scope, which would fire on every project', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/automation/rules')
        .set(as(attackerToken))
        .send({
          name: 'global',
          triggerType: TriggerType.TASK_CREATED,
          actionType: ActionType.ADD_COMMENT,
        });
      expect(res.status).toBe(HttpStatus.BAD_REQUEST);
      expect(
        await prisma.automationRule.count({ where: { name: 'global', createdBy: attacker.id } }),
      ).toBe(0);
    });
  });

  describe('automation: insiders and owners', () => {
    it('a plain member can read the rule but cannot change it', async () => {
      const read = await request(app.getHttpServer())
        .get(`/api/automation/rules/${victimRuleId}`)
        .set(as(memberToken));
      expect(read.status).toBe(HttpStatus.OK);
      expect(read.body.name).toBe(RULE_NAME);

      const write = await request(app.getHttpServer())
        .patch(`/api/automation/rules/${victimRuleId}`)
        .set(as(memberToken))
        .send({ name: 'member edit' });
      expect(write.status).toBe(HttpStatus.FORBIDDEN);
      expect((await ruleRow())?.name).toBe(RULE_NAME);
    });

    it('the owner lists, reads, updates, toggles and deletes their rule', async () => {
      const list = await request(app.getHttpServer())
        .get('/api/automation/rules')
        .set(as(victimToken));
      expect(list.status).toBe(HttpStatus.OK);
      expect(list.body.map((r: { id: string }) => r.id)).toContain(victimRuleId);

      const filtered = await request(app.getHttpServer())
        .get(`/api/automation/rules?organizationId=${victimOrgId}`)
        .set(as(victimToken));
      expect(filtered.status).toBe(HttpStatus.OK);
      expect(filtered.body.map((r: { id: string }) => r.id)).toContain(victimRuleId);

      const upd = await request(app.getHttpServer())
        .patch(`/api/automation/rules/${victimRuleId}`)
        .set(as(victimToken))
        .send({ name: 'renamed by owner' });
      expect(upd.status).toBe(HttpStatus.OK);
      expect((await ruleRow())?.name).toBe('renamed by owner');

      const tog = await request(app.getHttpServer())
        .patch(`/api/automation/rules/${victimRuleId}/toggle`)
        .set(as(victimToken));
      expect(tog.status).toBe(HttpStatus.OK);
      expect((await ruleRow())?.status).toBe('INACTIVE');

      const del = await request(app.getHttpServer())
        .delete(`/api/automation/rules/${victimRuleId}`)
        .set(as(victimToken));
      expect(del.status).toBe(HttpStatus.NO_CONTENT);
      expect(await ruleRow()).toBeNull();
    });

    it('creating in its own project derives the scope and ignores a forged creator', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/automation/rules')
        .set(as(attackerToken))
        .send({
          name: 'own project rule',
          triggerType: TriggerType.TASK_CREATED,
          actionType: ActionType.ADD_COMMENT,
          projectId: attackerProjectId,
          createdBy: victim.id,
        });
      expect(res.status).toBe(HttpStatus.CREATED);
      const row = await prisma.automationRule.findUnique({ where: { id: res.body.id } });
      expect(row?.createdBy).toBe(attacker.id);
      expect(row?.organizationId).toBe(attackerOrgId);
      expect(row?.projectId).toBe(attackerProjectId);
    });
  });

  describe('task ranks', () => {
    const reorderBody = (scopeId: string) => ({
      scopeType: ScopeType.PROJECT,
      scopeId,
      viewType: ViewType.LIST,
    });
    const rankRows = (taskId: string, scopeId: string) =>
      prisma.taskRank.count({ where: { taskId, scopeId } });

    it("a stranger cannot reorder the victim's task", async () => {
      const res = await request(app.getHttpServer())
        .patch(`/api/task-ranks/${victimTaskId}/reorder`)
        .set(as(attackerToken))
        .send(reorderBody(victimProjectId));
      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      expect(await rankRows(victimTaskId, victimProjectId)).toBe(0);
    });

    it("a user cannot plant its own task's rank in the victim's scope", async () => {
      const res = await request(app.getHttpServer())
        .patch(`/api/task-ranks/${attackerTaskId}/reorder`)
        .set(as(attackerToken))
        .send(reorderBody(victimProjectId));
      expect(res.status).toBe(HttpStatus.BAD_REQUEST);
      expect(await prisma.taskRank.count({ where: { scopeId: victimProjectId } })).toBe(0);
    });

    it('a project VIEWER cannot reorder through the tasks route', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/api/tasks/${victimTaskId}/reorder`)
        .set(as(viewerToken))
        .send(reorderBody(victimProjectId));
      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      expect(await rankRows(victimTaskId, victimProjectId)).toBe(0);
    });

    it('the owner reorders their own task through both routes', async () => {
      const a = await request(app.getHttpServer())
        .patch(`/api/task-ranks/${victimTaskId}/reorder`)
        .set(as(victimToken))
        .send(reorderBody(victimProjectId));
      expect(a.status).toBe(HttpStatus.OK);

      const b = await request(app.getHttpServer())
        .patch(`/api/tasks/${victimTaskId}/reorder`)
        .set(as(victimToken))
        .send(reorderBody(victimProjectId));
      expect(b.status).toBe(HttpStatus.OK);
      expect(await rankRows(victimTaskId, victimProjectId)).toBe(1);
    });
  });
});
