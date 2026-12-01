'use strict';

const defaults = require('../package.json');

// TODO: deal with IO Monad
const fs = require('fs');

module.exports = async function OP_BOOTSTRAP () {
  const now = new Date();
  const state = {
    bootstrap: '.weave/state.json',
    package: defaults,
    object: null
  };

  if (!fs.existsSync('.weave')) fs.mkdirSync('.weave');
  if (!fs.existsSync('.weave/state.json')) fs.utimesSync('.weave', now, now);

  const json = JSON.stringify(state, null, '  ');
  fs.writeFileSync('.weave/state.json', Buffer.from(json, 'utf8'));

  return {
    path: '.weave',
    state: state
  };
};
