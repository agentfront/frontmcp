// These options were migrated by @nx/webpack:convert-to-inferred from
// the project.json file and merged with the options in this file
const configValues = {
  build: {
    default: {
      target: 'node',
      compiler: 'tsc',
      main: './src/main.ts',
      sourceMap: true,
      tsConfig: './tsconfig.app.json',
      assets: [],
      externalDependencies: 'all',
      optimization: false,
      outputHashing: 'none',
      generatePackageJson: true,
      buildLibsFromSource: true,
      outputPath: '../../../dist/apps/e2e/demo-e2e-protocol-20260728',
    },
    production: { optimization: true },
  },
};

// Determine the correct configValue to use based on the configuration
const configuration = process.env.NX_TASK_TARGET_CONFIGURATION || 'default';

const buildOptions = {
  ...configValues.build.default,
  ...configValues.build[configuration],
};
const { NxAppWebpackPlugin } = require('@nx/webpack/app-plugin');
const { join } = require('path');

module.exports = {
  output: {
    path: join(__dirname, '../../../dist/apps/e2e/demo-e2e-protocol-20260728'),
    ...(process.env.NODE_ENV !== 'production' && {
      devtoolModuleFilenameTemplate: '[absolute-resource-path]',
    }),
  },
  mode: process.env.NODE_ENV === 'production' ? 'production' : 'development',
  devtool: 'eval-cheap-module-source-map',
  plugins: [new NxAppWebpackPlugin(buildOptions)],
};
