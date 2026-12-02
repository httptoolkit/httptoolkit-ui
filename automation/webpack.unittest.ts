import * as _ from 'lodash';
import * as Webpack from 'webpack';

import * as tmp from 'tmp';
tmp.setGracefulCleanup();

import commonConfig, { monacoWebpackPlugin } from './webpack.common';

commonConfig.mode = 'development';
commonConfig.entry = undefined;
commonConfig.plugins = [
    monacoWebpackPlugin,
    new Webpack.ProvidePlugin({
        'process': 'process/browser.js',
        'Buffer': ['buffer', 'Buffer']
    }),
];
commonConfig.output = {
    path: tmp.dirSync().name,
};
commonConfig.stats = 'errors-only';

export default commonConfig;