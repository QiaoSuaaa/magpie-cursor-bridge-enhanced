import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

const busy = () => new Error('另一个安装程序正在运行，请稍后重试');
const ownerPattern = /^(\d+)-[\da-f-]{36}\.owner$/;

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Access denied does not prove the process has exited.
    if (error.code === 'ESRCH') return false;
    return true;
  }
}

export async function acquireInstallerLock(root) {
  if (fs.existsSync(path.join(root, 'installer.lock'))) {
    throw new Error('发现无进程信息的旧 installer.lock；请确认没有安装程序运行后手动移除该锁');
  }
  const dir = path.join(root, 'installer-locks');
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  const owner = `${process.pid}-${randomUUID()}.owner`;
  const file = path.join(dir, owner);
  const release = () => {
    try { fs.unlinkSync(file); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  };

  // Publish a unique claim before checking peers. Two overlapping claims
  // cannot both see an empty peer list. If both back off, retry with jitter.
  // Stale claims have unique paths, so removal cannot touch a replacement.
  for (let attempt = 0; attempt < 6; attempt++) {
    fs.writeFileSync(file, '', {flag: 'wx', mode: 0o600});
    let acquired = false;
    try {
      acquired = true;
      for (const name of fs.readdirSync(dir)) {
        if (name === owner) continue;
        const match = ownerPattern.exec(name);
        const pid = match ? Number(match[1]) : 0;
        if (pid > 0 && pid <= 0x7fffffff && !isAlive(pid)) {
          try { fs.unlinkSync(path.join(dir, name)); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        } else {
          acquired = false;
        }
      }
      if (acquired) return release;
    } catch (error) {
      acquired = false;
      throw error;
    } finally {
      if (!acquired) release();
    }
    if (attempt < 5) await new Promise(resolve => setTimeout(resolve, 10 + Math.random() * 30));
  }
  throw busy();
}
