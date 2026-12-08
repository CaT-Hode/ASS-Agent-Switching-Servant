const path = require('node:path');
require('./runtime.cjs').start(path.join(__dirname, 'main.cjs'));
