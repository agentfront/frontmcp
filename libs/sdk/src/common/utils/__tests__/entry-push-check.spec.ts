import { entryPushCheck } from '../workload-owner.utils';

const workload = { entry: 'ci', issuer: 'https://platform.example' };
const agent = { clientId: 'wag:ci', extra: { principal: { sub: 'wag:ci', kind: 'machine', workload } } };

describe('entryPushCheck', () => {
  it('asks the registry about the entry of a WAG principal each time', async () => {
    const isWorkloadOwnerLive = jest.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const mayGoOn = entryPushCheck({ isWorkloadOwnerLive }, agent);

    expect([await mayGoOn?.(), await mayGoOn?.()]).toEqual([true, false]);
    expect(isWorkloadOwnerLive).toHaveBeenCalledWith(expect.objectContaining({ sub: 'wag:ci' }));
  });

  it('answers no while the registry cannot be read', async () => {
    const isWorkloadOwnerLive = jest.fn().mockRejectedValue(new Error('registry down'));

    await expect(entryPushCheck({ isWorkloadOwnerLive }, agent)?.()).resolves.toBe(false);
  });

  describe('for a person an ID-JAG named', () => {
    const claims = { sub: 'acme:U1', id_jag: { iss: 'https://acme.idp.example', entry: 'entry-1' } };

    it('asks about the entry their token names each time', async () => {
      const isIssuedTokenLive = jest.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      const mayGoOn = entryPushCheck({ isIssuedTokenLive }, { user: claims });

      expect([await mayGoOn?.(), await mayGoOn?.()]).toEqual([true, false]);
      expect(isIssuedTokenLive).toHaveBeenCalledWith(expect.objectContaining(claims));
    });

    it('answers no while the entry cannot be asked for', async () => {
      const isIssuedTokenLive = jest.fn().mockRejectedValue(new Error('database down'));
      await expect(entryPushCheck({ isIssuedTokenLive }, { user: claims })?.()).resolves.toBe(false);
    });

    it('asks nothing on a server that issues no tokens', () => {
      expect(entryPushCheck({}, { user: claims })).toBeUndefined();
    });
  });

  it('asks nothing for any other caller', () => {
    const isIssuedTokenLive = jest.fn();
    expect(entryPushCheck({ isIssuedTokenLive }, { clientId: 'ada', user: { sub: 'ada' } })).toBeUndefined();
    expect(entryPushCheck({ isIssuedTokenLive }, undefined)).toBeUndefined();
  });
});
