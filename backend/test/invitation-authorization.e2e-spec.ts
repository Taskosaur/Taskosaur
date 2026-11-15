import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, HttpStatus } from '@nestjs/common';
import * as request from 'supertest';
import { AppModule } from './../src/app.module';
import { PrismaService } from './../src/prisma/prisma.service';
import { JwtService } from '@nestjs/jwt';
import {
  Role,
  InvitationStatus,
  ProjectStatus,
  ProjectPriority,
  ProjectVisibility,
} from '@prisma/client';

/**
 * Three siblings on the invitations controller were missing the check the
 * fourth one has.
 *
 * createInvitation was hardened after the self-invite-as-OWNER advisory, and
 * deleteInvitation, resendInvitation and getEntityInvitations were left taking
 * nothing but an id from the URL. So any authenticated user, in any
 * organization or none, could:
 *
 *   - delete another organization's pending invitations, which is a denial of
 *     service against its onboarding;
 *   - call resend on another organization's invitation and receive a freshly
 *     minted, valid invitation token in the response body, a live credential
 *     for joining that scope;
 *   - enumerate every pending, declined and expired invitee email address for
 *     any organization, workspace or project id.
 *
 * Managing an invitation is administration of the scope it belongs to, so all
 * three now ask for the same authority as issuing one. A plain member is not
 * enough, which is checked here too, and the token no longer travels in any
 * response body: it goes to the invitee by email and nowhere else.
 */
describe('Invitation management requires authority over the scope (e2e)', () => {
  jest.setTimeout(60000);

  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;

  const stamp = `${Date.now()}`;
  const rnd = () => Math.random().toString(36).slice(2, 8);
  const createdUserIds: string[] = [];

  let ownerToken: string;
  let memberToken: string;
  let attackerToken: string;
  let victimOrgId: string;
  let victimWorkspaceId: string;
  let victimProjectId: string;
  let orgInvitationId: string;
  let workspaceInvitationId: string;
  let projectInvitationId: string;
  let orgInvitationToken: string;
  let inviteeEmail: string;

  const mkUser = async (label: string) => {
    const user = await prisma.user.create({
      data: {
        email: `inv-${label}-${stamp}-${rnd()}@example.com`,
        password: 'x',
        firstName: 'Inv',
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
    const owner = await mkUser('owner');
    const member = await mkUser('member');
    const attacker = await mkUser('attacker');

    const token = (u: { id: string; email: string }) =>
      jwt.sign({ sub: u.id, email: u.email, role: Role.MEMBER });
    ownerToken = token(owner);
    memberToken = token(member);
    attackerToken = token(attacker);

    const victimOrg = await prisma.organization.create({
      data: {
        name: `Inv Victim ${stamp}`,
        slug: `inv-victim-${stamp}-${rnd()}`,
        ownerId: owner.id,
      },
    });
    victimOrgId = victimOrg.id;
    await prisma.organizationMember.createMany({
      data: [
        { userId: owner.id, organizationId: victimOrg.id, role: Role.OWNER },
        { userId: member.id, organizationId: victimOrg.id, role: Role.MEMBER },
      ],
    });

    const workflow = await prisma.workflow.create({
      data: { name: `Inv Flow ${stamp}`, organizationId: victimOrg.id, isDefault: true },
    });
    const workspace = await prisma.workspace.create({
      data: {
        name: `Inv Ws ${stamp}`,
        slug: `inv-ws-${stamp}-${rnd()}`,
        organizationId: victimOrg.id,
      },
    });
    victimWorkspaceId = workspace.id;
    const project = await prisma.project.create({
      data: {
        name: 'Inv Project',
        slug: `inv-proj-${stamp}-${rnd()}`,
        workspaceId: workspace.id,
        status: ProjectStatus.PLANNING,
        priority: ProjectPriority.MEDIUM,
        visibility: ProjectVisibility.PRIVATE,
        createdBy: owner.id,
        workflowId: workflow.id,
        color: '#000000',
      },
    });
    victimProjectId = project.id;

    inviteeEmail = `inv-invitee-${stamp}-${rnd()}@example.com`;
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);

    const mkInvitation = async (scope: Record<string, string>) =>
      prisma.invitation.create({
        data: {
          inviterId: owner.id,
          inviteeEmail,
          role: Role.MEMBER,
          status: InvitationStatus.PENDING,
          token: `inv-token-${rnd()}${rnd()}${rnd()}`,
          expiresAt,
          ...scope,
        },
      });

    const orgInvitation = await mkInvitation({ organizationId: victimOrg.id });
    orgInvitationId = orgInvitation.id;
    orgInvitationToken = orgInvitation.token;
    workspaceInvitationId = (await mkInvitation({ workspaceId: workspace.id })).id;
    projectInvitationId = (await mkInvitation({ projectId: project.id })).id;
  });

  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { ownerId: { in: createdUserIds } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    await app.close();
  });

  describe('an attacker from outside the organization', () => {
    it('cannot delete a pending invitation', async () => {
      await request(app.getHttpServer())
        .delete(`/api/invitations/${orgInvitationId}`)
        .set('Authorization', `Bearer ${attackerToken}`)
        .expect(HttpStatus.FORBIDDEN);

      expect(await prisma.invitation.count({ where: { id: orgInvitationId } })).toBe(1);
    });

    it('cannot resend an invitation, so cannot mint a token for it', async () => {
      const res = await request(app.getHttpServer())
        .post(`/api/invitations/${orgInvitationId}/resend`)
        .set('Authorization', `Bearer ${attackerToken}`);

      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      expect(JSON.stringify(res.body)).not.toContain(orgInvitationToken);

      // The token must not have been rotated: a refusal that still rotated it
      // would be a denial of service against the real invitee.
      const after = await prisma.invitation.findUnique({ where: { id: orgInvitationId } });
      expect(after?.token).toBe(orgInvitationToken);
      expect(after?.status).toBe(InvitationStatus.PENDING);
    });

    it.each([
      ['organization', () => victimOrgId],
      ['workspace', () => victimWorkspaceId],
      ['project', () => victimProjectId],
    ])('cannot enumerate invitees of a %s it has no authority over', async (kind, id) => {
      const res = await request(app.getHttpServer())
        .get(`/api/invitations/entity/${kind}/${id()}`)
        .set('Authorization', `Bearer ${attackerToken}`);

      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      expect(JSON.stringify(res.body)).not.toContain(inviteeEmail);
    });

    it('cannot delete a workspace or project scoped invitation either', async () => {
      for (const id of [workspaceInvitationId, projectInvitationId]) {
        await request(app.getHttpServer())
          .delete(`/api/invitations/${id}`)
          .set('Authorization', `Bearer ${attackerToken}`)
          .expect(HttpStatus.FORBIDDEN);
        expect(await prisma.invitation.count({ where: { id } })).toBe(1);
      }
    });
  });

  describe('a plain member of the organization', () => {
    it('cannot delete an invitation', async () => {
      await request(app.getHttpServer())
        .delete(`/api/invitations/${orgInvitationId}`)
        .set('Authorization', `Bearer ${memberToken}`)
        .expect(HttpStatus.FORBIDDEN);

      expect(await prisma.invitation.count({ where: { id: orgInvitationId } })).toBe(1);
    });

    it('cannot resend an invitation', async () => {
      await request(app.getHttpServer())
        .post(`/api/invitations/${orgInvitationId}/resend`)
        .set('Authorization', `Bearer ${memberToken}`)
        .expect(HttpStatus.FORBIDDEN);
    });

    it('cannot enumerate the invitee list', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/invitations/entity/organization/${victimOrgId}`)
        .set('Authorization', `Bearer ${memberToken}`);

      expect(res.status).toBe(HttpStatus.FORBIDDEN);
      expect(JSON.stringify(res.body)).not.toContain(inviteeEmail);
    });
  });

  describe('the organization owner, who should be unaffected', () => {
    it('still lists the invitations, and the listing carries no tokens', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/invitations/entity/organization/${victimOrgId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(HttpStatus.OK);

      const emails = (res.body as { inviteeEmail: string }[]).map((i) => i.inviteeEmail);
      expect(emails).toContain(inviteeEmail);

      // `include` alone returns every scalar column, which put the live token
      // of each invitation into this listing.
      const body = JSON.stringify(res.body);
      expect(body).not.toContain(orgInvitationToken);
      for (const row of res.body as { token?: string }[]) {
        expect(row.token).toBeUndefined();
      }
    });

    it('still resends, and the new token is not in the response', async () => {
      const res = await request(app.getHttpServer())
        .post(`/api/invitations/${orgInvitationId}/resend`)
        .set('Authorization', `Bearer ${ownerToken}`);

      expect(res.status).toBe(HttpStatus.CREATED);
      expect(res.body.invitation?.token).toBeUndefined();

      // It really was rotated, so the absence above is withholding and not a
      // resend that quietly did nothing.
      const after = await prisma.invitation.findUnique({ where: { id: orgInvitationId } });
      expect(after?.token).not.toBe(orgInvitationToken);
      expect(JSON.stringify(res.body)).not.toContain(after!.token);
    });

    it('still deletes an invitation', async () => {
      await request(app.getHttpServer())
        .delete(`/api/invitations/${orgInvitationId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(HttpStatus.OK);

      expect(await prisma.invitation.count({ where: { id: orgInvitationId } })).toBe(0);
    });

    it('still lists workspace and project scoped invitations', async () => {
      await request(app.getHttpServer())
        .get(`/api/invitations/entity/workspace/${victimWorkspaceId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(HttpStatus.OK);

      await request(app.getHttpServer())
        .get(`/api/invitations/entity/project/${victimProjectId}`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(HttpStatus.OK);
    });
  });
});
