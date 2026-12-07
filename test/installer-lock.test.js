import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {acquireInstallerLock} from '../lib/installer-lock.js';

const moduleUrl = new URL('../lib/installer-lock.js', import.meta.url).href;
const worker = `
  import {acquireInstallerLock} from ${JSON.stringify(moduleUrl)};
  process.once('message', async () => {
    let release;
    try { release = await acquireInstallerLock(process.argv[1]); }
    catch (error) { process.send(error.message, () => process.exit(0)); return; }
    process.once('message', () => { release(); process.exit(0); });
    process.send('acquired');
  });
`;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-installer-lock-'));
  const children = new Set();
  t.after(async () => {
    await Promise.all([...children].map(({child, done}) => { child.kill(); return done; }));
    fs.rmSync(root, {recursive: true, force: true});
  });
  return {root, start() {
    const child = spawn(process.execPath, ['--input-type=module', '-e', worker, root], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc']
    });
    const done = once(child, 'exit');
    const reply = Promise.race([
      once(child, 'message').then(([message]) => message),
      done.then(([code, signal]) => { throw new Error(`lock worker exited before replying: ${code ?? signal}`); })
    ]);
    const handle = {child, done, reply};
    children.add(handle);
    done.then(() => children.delete(handle));
    child.send('start');
    return handle;
  }};
}

async function race(start, rounds) {
  for (let round = 0; round < rounds; round++) {
    const workers = Array.from({length: 6}, start);
    const replies = await Promise.all(workers.map(worker => worker.reply));
    assert.equal(replies.filter(reply => reply === 'acquired').length, 1, replies.join(', '));
    for (const reply of replies.filter(reply => reply !== 'acquired')) {
      assert.match(reply, /另一个安装程序正在运行/);
    }
    workers[replies.indexOf('acquired')].child.send('release');
    await Promise.all(workers.map(worker => worker.done));
  }
}

test('concurrent installers keep exactly one owner and release it normally', {timeout: 15000}, async t => {
  const {root, start} = fixture(t);
  await race(start, 3);
  assert.deepEqual(fs.readdirSync(path.join(root, 'installer-locks')), []);
});

test('concurrent installers recover a forcibly terminated owner without stealing a live lock', {timeout: 15000}, async t => {
  const {root, start} = fixture(t);
  const owner = start();
  assert.equal(await owner.reply, 'acquired');
  await assert.rejects(acquireInstallerLock(root), /另一个安装程序正在运行/);
  owner.child.kill('SIGKILL');
  await owner.done;
  const dir = path.join(root, 'installer-locks');
  assert.equal(fs.readdirSync(dir).length, 1);
  await race(start, 3);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('an old lock with no owner information is never deleted automatically', async t => {
  const {root} = fixture(t);
  const legacy = path.join(root, 'installer.lock');
  fs.mkdirSync(legacy);
  await assert.rejects(acquireInstallerLock(root), /无进程信息/);
  assert.ok(fs.statSync(legacy).isDirectory());
});

test('a previous release callback cannot remove a later owner in the same process', async t => {
  const {root} = fixture(t);
  const releaseFirst = await acquireInstallerLock(root);
  releaseFirst();
  const releaseSecond = await acquireInstallerLock(root);
  releaseFirst();
  await assert.rejects(acquireInstallerLock(root), /另一个安装程序正在运行/);
  releaseSecond();
});
