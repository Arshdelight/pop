#!/usr/bin/env node
import { dispatch } from './cli/dispatch.js';
import { reportFatal } from './cli/errors.js';

(async () => {
  try {
    process.exitCode = await dispatch(process.argv.slice(2));
  } catch (e) {
    process.exitCode = reportFatal(e);
  }
})();
