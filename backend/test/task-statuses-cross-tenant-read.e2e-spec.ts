import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, HttpStatus } from '@nestjs/common';
import * as request from 'supertest';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/prisma/prisma.service';
import { JwtService } from '@nestjs/jwt';
import { Role, ProjectStatus, ProjectPriority, ProjectVisibility } from '@prisma/client';

/**
 * The read half of the task-statuses tenant boundary, which 742d0a6 missed.
 *
 * That commit added membership checks to create, update, updatePositions,
 * remove, restore and createFromProject, and left all four read methods taking
 * no caller at all. Two of them needed no identifier either: findAll and
 * findDeleted treated an absent scope parameter as "no filter", so a single
 * parameterless request returned every organization's rows. findDeleted also
 * joins deletedByUser, so it handed out the email address and name of whoever
 * deleted a status in any organization.
 *
 * The module's own comment said reading was open "to any member", while the
 * code checked no membership at all. The sibling workflows module scoped its
 * reads in the same commit, which is what made this drift rather than intent.
 *
 * A deliberately PUBLIC project is excluded: its board is meant to be readable
 * and the unauthenticated public API already serves these statuses for it. Both
 * reports say so explicitly, and the last test here pins that exception down so
 * the fix does not quietly grow into it.
 */
describe('Task status reads are scoped to the caller (e2e)', () => {
  jest.setTimeout(60000);

  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;

  const stamp = `${Date.now()}`;
  const rnd = () => Math.random().toString(36).slice(2, 8);
  const createdUserIds: string[] = [];

  const VICTIM_WORKFLOW_NAME = `Falcon M&A Pipeline ${stamp}`;
  const VICTIM_STATUS_NAME = `Victim Confidential Status ${stamp}`;
  const VICTIM_DELETED_STATUS_NAME = `Victim Deleted Status ${stamp}`;

  let victimToken: string;
  let attackerToken: string;
  let victimOrgId: string;
  let victimWorkflowId: string;
  let victimStatusId: string;
  let victimDeletedStatusId: string;
  let victimPrivateProjectId: string;
  let victimOwnerEmail: string;
  let publicProjectId: string;

  const mkUser = async (label: string) => {
    const user = await prisma.user.create({
      data: {
        email: `tsr-${label}-${stamp}-${rnd()}@example.com`,
        password: 'x',
        firstName: 'TSR',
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
    victimOwnerEmail = victim.email;

    const token = (u: { id: string; email: string }) =>
      jwt.sign({ sub: u.id, email: u.email, role: Role.MEMBER });
    victimToken = token(victim);
    attackerToken = token(attacker);

    // VictimCorp, with nothing public in it.
    const victimOrg = await prisma.organization.create({
      data: {
        name: `TSRV ${stamp}`,
        slug: `tsrv-${stamp}-${rnd()}`,
        ownerId: victim.id,
      },
    });
    victimOrgId = victimOrg.id;
    await prisma.organizationMember.create({
      data: { userId: victim.id, organizationId: victimOrg.id, role: Role.OWNER },
    });

    const victimWorkflow = await prisma.workflow.create({
      data: {
        name: VICTIM_WORKFLOW_NAME,
        description: 'Confidential: acquisition pending board vote',
        organizationId: victimOrg.id,
        isDefault: true,
      },
    });
    victimWorkflowId = victimWorkflow.id;

    const liveStatus = await prisma.taskStatus.create({
      data: {
        name: VICTIM_STATUS_NAME,
        color: '#ff0000',
        position: 1,
        workflowId: victimWorkflow.id,
        category: 'TODO',
      },
    });
    victimStatusId = liveStatus.id;

    const deletedStatus = await prisma.taskStatus.create({
      data: {
        name: VICTIM_DELETED_STATUS_NAME,
        color: '#00ff00',
        position: 2,
        workflowId: victimWorkflow.id,
        category: 'DONE',
        deletedAt: new Date(),
        deletedBy: victim.id,
      },
    });
    victimDeletedStatusId = deletedStatus.id;

    const victimWorkspace = await prisma.workspace.create({
      data: {
        name: `TSRV Ws ${stamp}`,
        slug: `tsrv-ws-${stamp}-${rnd()}`,
        organizationId: victimOrg.id,
      },
    });
    const victimProject = await prisma.project.create({
      data: {
        name: 'Acquisition Roadmap',
        slug: `tsrv-proj-${stamp}-${rnd()}`,
        workspaceId: victimWorkspace.id,
        status: ProjectStatus.PLANNING,
        priority: ProjectPriority.MEDIUM,
        visibility: ProjectVisibility.PRIVATE,
        createdBy: victim.id,
        workflowId: victimWorkflow.id,
        color: '#000000',
      },
    });
    victimPrivateProjectId = victimProject.id;

    // A separate organization with a PUBLIC project, for the exception.
    const publicOwner = await mkUser('publicowner');
    const publicOrg = await prisma.organization.create({
      data: {
        name: `TSRP ${stamp}`,
        slug: `tsrp-${stamp}-${rnd()}`,
        ownerId: publicOwner.id,
      },
    });
    await prisma.organizationMember.create({
      data: { userId: publicOwner.id, organizationId: publicOrg.id, role: Role.OWNER },
    });
    const publicWorkflow = await prisma.workflow.create({
      data: { name: `TSRP Flow ${stamp}`, organizationId: publicOrg.id, isDefault: true },
    });
    await prisma.taskStatus.create({
      data: {
        name: 'Public To Do',
        color: '#0000ff',
        position: 1,
        workflowId: publicWorkflow.id,
        category: 'TODO',
      },
    });
    const publicWorkspace = await prisma.workspace.create({
      data: {
        name: `TSRP Ws ${stamp}`,
        slug: `tsrp-ws-${stamp}-${rnd()}`,
        organizationId: publicOrg.id,
      },
    });
    const publicProject = await prisma.project.create({
      data: {
        name: 'Public Roadmap',
        slug: `tsrp-proj-${stamp}-${rnd()}`,
        workspaceId: publicWorkspace.id,
        status: ProjectStatus.PLANNING,
        priority: ProjectPriority.MEDIUM,
        visibility: ProjectVisibility.PUBLIC,
        createdBy: publicOwner.id,
        workflowId: publicWorkflow.id,
        color: '#000000',
      },
    });
    publicProjectId = publicProject.id;

    // AttackerCorp, so the attacker is a normal user of the instance rather
    // than an account with nothing of its own.
    const attackerOrg = await prisma.organization.create({
      data: {
        name: `TSRA ${stamp}`,
        slug: `tsra-${stamp}-${rnd()}`,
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

  describe('an attacker who is a member of no victim organization', () => {
    it('gets no victim rows from a parameterless GET /task-statuses', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/task-statuses')
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.OK);

      const ids = (res.body as { id: string }[]).map((s) => s.id);
      expect(ids).not.toContain(victimStatusId);

      const body = JSON.stringify(res.body);
      expect(body).not.toContain(VICTIM_STATUS_NAME);
      expect(body).not.toContain(VICTIM_WORKFLOW_NAME);
      expect(body).not.toContain(victimOrgId);
    });

    it('gets no victim rows, and no member emails, from GET /task-statuses/deleted', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/task-statuses/deleted')
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.OK);

      const ids = (res.body as { id: string }[]).map((s) => s.id);
      expect(ids).not.toContain(victimDeletedStatusId);

      const body = JSON.stringify(res.body);
      expect(body).not.toContain(VICTIM_DELETED_STATUS_NAME);
      // The join that made this worse than a metadata leak.
      expect(body).not.toContain(victimOwnerEmail);
    });

    it('cannot read a victim status by id', async () => {
      await request(app.getHttpServer())
        .get(`/api/task-statuses/${victimStatusId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.FORBIDDEN);
    });

    it('cannot read a victim private project’s statuses', async () => {
      await request(app.getHttpServer())
        .get(`/api/task-statuses/project?projectId=${victimPrivateProjectId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.FORBIDDEN);
    });

    it('cannot aim the workflow filter at a victim workflow', async () => {
      await request(app.getHttpServer())
        .get(`/api/task-statuses?workflowId=${victimWorkflowId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.FORBIDDEN);
    });

    it('cannot aim the organization filter at the victim organization', async () => {
      await request(app.getHttpServer())
        .get(`/api/task-statuses?organizationId=${victimOrgId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.FORBIDDEN);
    });

    it('cannot aim the deleted filter at a victim workflow', async () => {
      await request(app.getHttpServer())
        .get(`/api/task-statuses/deleted?workflowId=${victimWorkflowId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.FORBIDDEN);
    });
  });

  describe('the victim, who should be unaffected', () => {
    it('still lists its own statuses with no parameters', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/task-statuses')
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);

      expect((res.body as { id: string }[]).map((s) => s.id)).toContain(victimStatusId);
    });

    it('still lists its own deleted statuses', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/task-statuses/deleted')
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);

      expect((res.body as { id: string }[]).map((s) => s.id)).toContain(victimDeletedStatusId);
    });

    it('still reads its own status by id', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/task-statuses/${victimStatusId}`)
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);

      expect(res.body.id).toBe(victimStatusId);
    });

    it('still reads its own project statuses and uses both filters', async () => {
      await request(app.getHttpServer())
        .get(`/api/task-statuses/project?projectId=${victimPrivateProjectId}`)
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);

      await request(app.getHttpServer())
        .get(`/api/task-statuses?workflowId=${victimWorkflowId}`)
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);

      await request(app.getHttpServer())
        .get(`/api/task-statuses?organizationId=${victimOrgId}`)
        .set('Authorization', `Bearer ${victimToken}`)
        .expect(HttpStatus.OK);
    });
  });

  describe('a deliberately public project', () => {
    it('still serves its statuses to a non-member, which is the documented exception', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/task-statuses/project?projectId=${publicProjectId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.OK);

      expect((res.body as { name: string }[]).map((s) => s.name)).toContain('Public To Do');
    });
  });
});
