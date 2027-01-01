'use strict';

const assert = require('node:assert/strict');
const { test, after } = require('node:test');

let answer = { canceled: true, filePaths: [] };
const electronId = require.resolve('electron');
const previous = require.cache[electronId];
require.cache[electronId] = {
  id: electronId, filename: electronId, loaded: true,
  exports: { dialog: { showOpenDialog: async () => answer } },
};
const { desktopDispatch } = require('./desktopHost.cjs');
after(() => {
  if (previous) require.cache[electronId] = previous;
  else delete require.cache[electronId];
});

function pickedRecord() {
  const remembered = [];
  return { remembered, picked: { remember: (paths) => remembered.push(paths), list: () => remembered.flat() } };
}

test('the open dialog keeps every file and folder the person picked', async () => {
  const { remembered, picked } = pickedRecord();
  answer = { canceled: false, filePaths: ['/Users/Shared/report.txt', '/Users/Shared/notes.txt'] };
  const chosen = await desktopDispatch({}, 'plugin:dialog|open', { args: { options: { multiple: true } }, picked });
  assert.deepEqual(chosen, ['/Users/Shared/report.txt', '/Users/Shared/notes.txt']);
  answer = { canceled: false, filePaths: ['/Users/Shared'] };
  assert.equal(await desktopDispatch({}, 'plugin:dialog|open', { args: { options: { directory: true } }, picked }), '/Users/Shared');
  assert.deepEqual(remembered, [['/Users/Shared/report.txt', '/Users/Shared/notes.txt'], ['/Users/Shared']]);
});

test('a cancelled open dialog keeps nothing', async () => {
  const { remembered, picked } = pickedRecord();
  answer = { canceled: true, filePaths: [] };
  assert.equal(await desktopDispatch({}, 'plugin:dialog|open', { args: { options: {} }, picked }), null);
  assert.deepEqual(remembered, []);
});
