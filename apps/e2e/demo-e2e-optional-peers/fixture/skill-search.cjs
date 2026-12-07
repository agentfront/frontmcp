// A server with one skill, searched through connect(), loaded from the built @frontmcp/sdk as a project installs it.
require('reflect-metadata');
const { App, connect, LogLevel, skill } = require('@frontmcp/sdk');

const deploySkill = skill({ name: 'deploy-app', description: 'Deploy the app', instructions: 'Run the deploy.' });
class SkillsApp {}
App({ id: 'skills', name: 'Skills', skills: [deploySkill] })(SkillsApp);

(async () => {
  const client = await connect({
    info: { name: 'optional-peers-skills', version: '1.0.0' },
    apps: [SkillsApp],
    logging: { level: LogLevel.Error },
  });
  try {
    const { skills } = await client.searchSkills('deploy');
    console.log(`found: ${skills.map((found) => found.id).join(',')}`);
  } catch (error) {
    console.log(`refused: ${error.message}`);
  } finally {
    await client.close();
  }
})();
