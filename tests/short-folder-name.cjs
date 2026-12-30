'use strict';

// Loaded before the scorekeeper. Acts like a Windows folder that has a short name too, such as C:\Users\RUNNER~1:
// process.cwd() and fs.realpathSync() keep the short name, git and fs.realpathSync.native() give the long one.
// The test starts in the long folder and makes the short name by adding ~1.
const fs = require('fs');

const { realpathSync } = fs;
const cwd = process.cwd();
const long = realpathSync.native(cwd);
const short = `${long}~1`;
const swap = (file, from, to) => (file === from || file.startsWith(`${from}/`) ? to + file.slice(from.length) : file);

process.cwd = () => swap(cwd, long, short);
fs.realpathSync = (file) => (swap(file, short, long) === file ? realpathSync(file) : swap(realpathSync(file), long, short));
fs.realpathSync.native = realpathSync.native;
