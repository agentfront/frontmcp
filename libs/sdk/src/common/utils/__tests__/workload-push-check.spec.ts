import { workloadPushCheck } from '../workload-owner.utils';

const workload = { entry: 'ci', issuer: 'https://platform.example' };
const agent = { clientId: 'wag:ci', extra: { principal: { sub: 'wag:ci', kind: 'machine', workload } } };

describe('workloadPushCheck', () => {
  it('asks the registry about the entry of a WAG principal each time', async () => {
    const isWorkloadOwnerLive = jest.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const mayGoOn = workloadPushCheck({ isWorkloadOwnerLive }, agent);

    expect([await mayGoOn?.(), await mayGoOn?.()]).toEqual([true, false]);
    expect(isWorkloadOwnerLive).toHaveBeenCalledWith(expect.objectContaining({ sub: 'wag:ci' }));
  });

  it('answers no while the registry cannot be read', async () => {
    const isWorkloadOwnerLive = jest.fn().mockRejectedValue(new Error('registry down'));

    await expect(workloadPushCheck({ isWorkloadOwnerLive }, agent)?.()).resolves.toBe(false);
  });

  it('asks nothing for any other caller', () => {
    expect(workloadPushCheck({}, { clientId: 'ada' })).toBeUndefined();
    expect(workloadPushCheck({}, undefined)).toBeUndefined();
  });
});
