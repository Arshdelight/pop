import fs from 'node:fs';
import path from 'node:path';

/**
 * 续签的跨进程文件锁。
 *
 * 来由：多个 practi 进程共用一个配置家（PRACTI_HOME，默认 ~/.practi）时，身份文件是同一份、
 * refresh_token 也是同一个。两个进程同时发现 access token 过期，就各拿同一个旧 refresh_token
 * 去 hub 换新；hub 做了 refresh 轮换，后到的请求被当成“重用”（盗用警报），整族令牌被吊销，
 * 用户被迫重新 `practi login`。所以续签前先在本配置家拿 `refresh.lock`（排它创建，内容是持有
 * 者的 pid），拿到后重读身份文件——别的进程刚续过就直接用它的凭据，不再发第二个请求。
 *
 * 抢占规则（锁只在并发时防撞车，持有者多半已死时不让后来人白等）：
 * - mtime 距今超过 REFRESH_LOCK_STALE_MS——持有者多半已死（或挂死了），抢；
 * - 内容是正整数 pid 且该进程已不存在（kill(pid,0) 报 ESRCH）——死者的遗锁，抢；
 *   EPERM 说明进程在、只是不属于自己，算活着；内容不是 pid 只按 mtime 判；读不出
 *   （Windows 上杀软的瞬时占用等）不当成失效，继续等——60 秒兜底还在；
 * - 累计等了 60 秒还拿不到——兜底抢（防时钟异常导致永远等）。
 * 释放只删内容是自己 pid 的锁：被超龄抢占后文件已是别人的，盲删会放行第三个进程。
 * 锁拿不到（EACCES 之类，不是被占）不失败：锁只是为了并发时不撞车，它拿不到不能让
 * 单进程的续签失败——放弃加锁直接执行。
 */

/** 锁文件超过这个时长没动过，视为持有者已死，可抢占 */
export const REFRESH_LOCK_STALE_MS = 30_000;
/** 等锁的轮询间隔 */
const LOCK_POLL_MS = 25;
/** 累计等待超过这个时长就抢占（兜底：防时钟异常导致永远等） */
const LOCK_MAX_WAIT_MS = 60_000;

/** 配置家里的锁文件路径 */
export function refreshLockPath(dataDir: string): string {
  return path.join(dataDir, 'refresh.lock');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** pid 活着吗：ESRCH＝不存在；EPERM 之类＝在、只是不属于自己（算活着） */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * 锁是否已失效（该抢了）：mtime 超龄 / 死者的遗锁 / 等满兜底时长。stat 或读内容时文件
 * 已消失（别的等待者刚抢走，ENOENT）→ 返回 true，调用方立刻重试创建；其它错误判不了
 * （EPERM、EBUSY、杀软的瞬时占用等）→ 当没失效，继续等，60 秒兜底还在。
 */
function lockIsStale(lockPath: string, waitedMs: number): boolean {
  if (waitedMs >= LOCK_MAX_WAIT_MS) return true;
  let st: fs.Stats;
  try {
    st = fs.statSync(lockPath);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  }
  if (Date.now() - st.mtimeMs > REFRESH_LOCK_STALE_MS) return true;
  try {
    const pid = Number(fs.readFileSync(lockPath, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0 && !pidAlive(pid)) return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  }
  return false;
}

/**
 * 在 fn 执行期间持有本配置家的续签锁。拿锁＝排它创建锁文件（内容 `${pid}\n`）；被占就
 * 25ms 一轮地等，每轮先判失效、失效就抢占后立刻重试创建（可能被别的等待者抢先，无所谓，
 * 继续循环）。释放走 finally 且只删内容是自己 pid 的锁（见文件头），同时挂
 * process.once('exit')——进程被 Ctrl-C 或未捕获异常打断时也把锁文件带走，别留一个
 * “活着但没人持有”的锁让后面的进程白等 30 秒。
 */
export async function withRefreshLock<T>(dataDir: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = refreshLockPath(dataDir);
  const release = (): void => {
    // 只删自己的锁：被抢占后文件已是别人的，盲删会放行第三个进程
    let owner: string;
    try {
      owner = fs.readFileSync(lockPath, 'utf8').trim();
    } catch {
      return; // 没了或读不出：都不是我们的了，不删
    }
    if (owner !== String(process.pid)) return;
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // 刚被别人抢走删了
    }
  };
  let held = false;
  try {
    let waitedMs = 0;
    for (;;) {
      let acquired = false;
      try {
        const fd = fs.openSync(lockPath, 'wx');
        try {
          fs.writeFileSync(fd, `${process.pid}\n`);
        } finally {
          fs.closeSync(fd);
        }
        acquired = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
          // EACCES 之类：放弃加锁、直接执行（见文件头）
          return await fn();
        }
      }
      if (acquired) {
        held = true;
        process.once('exit', release);
        break;
      }
      // 锁已被占：先判失效，失效就抢占（别的等待者抢先删了就算了），立刻重试创建；
      // 还活着就等一轮再来
      if (lockIsStale(lockPath, waitedMs)) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // 已被别人抢走删了（ENOENT）——下一轮重试创建
        }
        continue;
      }
      await sleep(LOCK_POLL_MS);
      waitedMs += LOCK_POLL_MS;
    }
    return await fn();
  } finally {
    if (held) {
      process.off('exit', release);
      release();
    }
  }
}
