import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { SsoSettingsService } from './sso-settings.service';

const ORG = 'org-1';
const OWNER = 'owner-1';

function build(options: { enabled?: boolean; txt?: string[]; heldElsewhere?: boolean } = {}) {
  const claim = {
    id: 'd1',
    organizationId: ORG,
    domain: 'acme.com',
    verificationToken: 'tok123',
    verifiedAt: null as Date | null,
    lastCheckedAt: null,
    createdAt: new Date(),
  };
  const prisma = {
    organizationSso: {
      findUnique: jest.fn().mockResolvedValue({
        organizationId: ORG,
        enabled: options.enabled ?? true,
        enforced: false,
        defaultRole: 'MEMBER',
        brokerClientId: null,
      }),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    ssoDomain: {
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest
        .fn()
        .mockImplementation((args: { where: { id?: string } }) =>
          Promise.resolve(args.where.id ? claim : null),
        ),
      findFirst: jest.fn().mockResolvedValue(options.heldElsewhere ? { id: 'other' } : null),
      findMany: jest.fn().mockResolvedValue([claim]),
      create: jest.fn().mockResolvedValue(claim),
      update: jest.fn().mockResolvedValue(claim),
      delete: jest.fn().mockResolvedValue(claim),
    },
  };
  const memberships = { assertOwner: jest.fn().mockResolvedValue(undefined) };
  const broker = {
    isConfigured: jest.fn().mockReturnValue(true),
    saveConnection: jest.fn().mockResolvedValue('client-1'),
    deleteConnection: jest.fn(),
    serviceProviderDetails: jest.fn().mockReturnValue({
      acsUrl: 'https://sso.test/api/oauth/saml',
      entityId: 'https://saml.test',
      oidcRedirectUrl: 'https://sso.test/api/oauth/oidc',
    }),
  };
  const dns = { resolveTxt: jest.fn().mockResolvedValue(options.txt ?? []) };
  const service = new SsoSettingsService(
    prisma as never,
    memberships as never,
    broker as never,
    dns as never,
  );
  return { service, prisma, dns, broker, memberships };
}

describe('SsoSettingsService', () => {
  describe('adding a domain', () => {
    it('needs staff to have switched SSO on', async () => {
      const { service } = build({ enabled: false });
      await expect(service.addDomain(ORG, OWNER, 'acme.com')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('refuses public mailbox domains', async () => {
      const { service } = build();
      await expect(service.addDomain(ORG, OWNER, 'gmail.com')).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('refuses a domain another organization has verified', async () => {
      const { service } = build({ heldElsewhere: true });
      await expect(service.addDomain(ORG, OWNER, 'acme.com')).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('stores the normalized domain with a random token and shows the TXT record', async () => {
      const { service, prisma } = build();
      const view = await service.addDomain(ORG, OWNER, 'https://ACME.com/');
      expect(prisma.ssoDomain.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ organizationId: ORG, domain: 'acme.com' }),
      });
      expect(view.domains[0]).toMatchObject({
        txtRecordName: 'acme.com',
        txtRecordValue: 'zeyoo-verification=tok123',
        verified: false,
      });
    });
  });

  describe('verifying a domain', () => {
    it('marks it verified when the TXT record is published', async () => {
      const { service, prisma, dns } = build({
        txt: ['v=spf1 -all', 'zeyoo-verification=tok123'],
      });
      await service.verifyDomain(ORG, OWNER, 'd1');
      expect(dns.resolveTxt).toHaveBeenCalledWith('acme.com');
      expect(prisma.ssoDomain.update).toHaveBeenCalledWith({
        where: { id: 'd1' },
        data: expect.objectContaining({ verifiedAt: expect.any(Date) }),
      });
    });

    it('only records the check when the record is missing or wrong', async () => {
      const { service, prisma } = build({ txt: ['zeyoo-verification=someone-else'] });
      await service.verifyDomain(ORG, OWNER, 'd1');
      const data = prisma.ssoDomain.update.mock.calls[0][0].data;
      expect(data.lastCheckedAt).toBeInstanceOf(Date);
      expect(data.verifiedAt).toBeUndefined();
    });

    it('will not verify a domain someone else verified first', async () => {
      const { service } = build({ txt: ['zeyoo-verification=tok123'], heldElsewhere: true });
      await expect(service.verifyDomain(ORG, OWNER, 'd1')).rejects.toBeInstanceOf(
        ConflictException,
      );
    });
  });

  describe('policy', () => {
    it('cannot enforce SSO before a provider is connected and a domain verified', async () => {
      const { service } = build();
      await expect(service.updatePolicy(ORG, OWNER, { enforced: true })).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('lets the owner change the default role for new joiners', async () => {
      const { service, prisma } = build();
      await service.updatePolicy(ORG, OWNER, { defaultRole: 'OWNER' });
      expect(prisma.organizationSso.update).toHaveBeenCalledWith({
        where: { organizationId: ORG },
        data: { enforced: undefined, defaultRole: 'OWNER' },
      });
    });
  });

  it('passes a SAML metadata URL to the broker and keeps a summary', async () => {
    const { service, broker, prisma } = build();
    await service.saveConnection(ORG, OWNER, {
      protocol: 'SAML',
      providerKind: 'OKTA',
      metadataUrl: 'https://acme.okta.com/app/xyz/sso/saml/metadata',
    });
    expect(broker.saveConnection).toHaveBeenCalledWith(ORG, {
      protocol: 'SAML',
      metadataUrl: 'https://acme.okta.com/app/xyz/sso/saml/metadata',
      metadataXml: undefined,
    });
    expect(prisma.organizationSso.update).toHaveBeenCalledWith({
      where: { organizationId: ORG },
      data: expect.objectContaining({ protocol: 'SAML', brokerClientId: 'client-1' }),
    });
  });
});
