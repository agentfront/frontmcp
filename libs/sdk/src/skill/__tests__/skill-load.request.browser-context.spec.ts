import { describeSkillLoadRequests } from './skill-load.request.suite';

jest.mock('#async-context', () => jest.requireActual('../../../../utils/src/async-context/browser-async-context'));

describeSkillLoadRequests('the browser async context');
