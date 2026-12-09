const { NxAppWebpackPlugin } = require('@nx/webpack/app-plugin');
const { join } = require('path');

// The production configuration of the build-local target turns optimization on.
const configuration = process.env.NX_TASK_TARGET_CONFIGURATION || 'default';

module.exports = {
  output: {
    path: join(__dirname, '../../../dist/apps/e2e/demo-e2e-remote-local'),
    ...(process.env.NODE_ENV !== 'production' && {
      devtoolModuleFilenameTemplate: '[absolute-resource-path]',
    }),
  },
  mode: 'development',
  devtool: 'eval-cheap-module-source-map',
  plugins: [
    new NxAppWebpackPlugin({
      target: 'node',
      compiler: 'tsc',
      main: './src/local-mcp-server/main.ts',
      sourceMap: true,
      tsConfig: './tsconfig.app.json',
      assets: [],
      externalDependencies: 'all',
      optimization: configuration === 'production',
      outputHashing: 'none',
      generatePackageJson: true,
      buildLibsFromSource: true,
      outputPath: '../../../dist/apps/e2e/demo-e2e-remote-local',
    }),
  ],
};
