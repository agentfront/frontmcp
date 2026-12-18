import { ambiguousAudienceHosts, requestChosenAudienceHosts } from '../transparent-audience.utils';

const unconfigured = { publicUrlPinned: false, allowedHostnames: ['desk.example.com', 'billing.example.com'] };

describe('requestChosenAudienceHosts', () => {
  it('names each allowed hostname once, leaving empty names out', () => {
    const config = {
      ...unconfigured,
      allowedHostnames: ['desk.example.com', '', 'desk.example.com', 'billing.example.com'],
    };

    expect(requestChosenAudienceHosts(config)).toEqual(['desk.example.com', 'billing.example.com']);
  });

  it.each([
    ['expectedAudience', { expectedAudience: 'https://desk.example.com' }],
    ['an expectedAudience list', { expectedAudience: ['https://desk.example.com'] }],
    ['audienceFromRequestHost', { audienceFromRequestHost: true }],
    ['FRONTMCP_PUBLIC_URL', { publicUrlPinned: true }],
  ])('names none once %s sets the audience', (_name, extra) => {
    expect(requestChosenAudienceHosts({ ...unconfigured, ...extra })).toEqual([]);
  });

  it('names none without allowed hosts', () => {
    expect(requestChosenAudienceHosts({ publicUrlPinned: false, allowedHostnames: [] })).toEqual([]);
  });
});

describe('ambiguousAudienceHosts', () => {
  it('names the hosts when the allowed hosts name several and nothing sets the audience', () => {
    expect(ambiguousAudienceHosts(unconfigured)).toEqual(['desk.example.com', 'billing.example.com']);
  });

  it.each([
    ['one host', ['desk.example.com']],
    ['one host listed twice', ['desk.example.com', 'desk.example.com']],
    ['no host', []],
  ])('names none with %s', (_name, allowedHostnames) => {
    expect(ambiguousAudienceHosts({ publicUrlPinned: false, allowedHostnames })).toEqual([]);
  });

  it('names none once expectedAudience sets the audience', () => {
    expect(ambiguousAudienceHosts({ ...unconfigured, expectedAudience: 'https://desk.example.com' })).toEqual([]);
  });
});
