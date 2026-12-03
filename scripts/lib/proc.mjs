/**
 * 子进程封装 —— 初始化引擎（阶段 4 install）与校验脚本（第 12 项断言）共用。
 *
 * 为什么单独一个文件：
 * 两处都要「跑一条命令 → 把输出逐行转成事件 → 拿退出码 + 出错时看最后几行」。
 * 各写一份的话，Windows 的 `.cmd` 处理、超时、尾部输出采集迟早分叉，
 * 而分叉的症状是「install 阶段能跑、verify 说命令不存在」这种极难归因的问题。
 *
 * Windows 上 `pnpm` / `npm` 是 `.cmd` 脚本，而 `shell: false` 的 spawn 走 CreateProcess，
 * 不会自动补扩展名 —— 直接 `spawn('pnpm')` 会以 ENOENT 失败。官方推荐的绕法是经 cmd.exe 调用。
 *
 * 这不违反「参数数组、不经 shell 解析」那条纪律：命令名与参数都是常量，
 * 或来自已经在 plan.mjs 里过过白名单的值，并且是**逐项作为 argv** 传进 cmd.exe 的，
 * 全程没有任何字符串拼接，因此没有一个参数能被解释成第二条命令。
 */
import { spawn, spawnSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

/** 出错时保留的尾部输出行数：够看清原因，又不会把日志刷爆 */
export const TAIL_LINES = 20;

/** 把命令映射成「可执行的 argv」。Windows 上包一层 cmd.exe，其余平台原样返回。 */
export function spawnSpec(bin, args) {
  if (process.platform === 'win32') {
    return [process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', bin, ...args]];
  }
  return [bin, args];
}

/**
 * 按 `\n` 切分流数据。最后一段没有换行的残余留在缓冲里，等下一次或收尾时再处理。
 *
 * 解码必须交给 `StringDecoder`，不能对每个 chunk 直接 `String(chunk)`：
 * 管道另一端是按**字节**切块的（默认 64 KB），一个中文字符的 3 个字节完全可能
 * 横跨两块。逐块 `toString('utf8')` 会在切点各留一个 U+FFFD，日志里就成了
 * `安装���：依赖` —— 而初始化引擎的输出恰恰全是中文，安装阶段的日志一长就必然踩到。
 * `StringDecoder` 把不完整的多字节序列留到下一块再拼，`end()` 才吐出真正的残尾。
 */
export function lineReader(onLine) {
  let buffer = '';
  const decoder = new StringDecoder('utf8');
  return {
    push(chunk) {
      // 允许直接喂字符串（自测与部分调用方这么用），Buffer 才走解码器。
      buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      for (let index = buffer.indexOf('\n'); index !== -1; index = buffer.indexOf('\n')) {
        onLine(buffer.slice(0, index).replace(/\r$/, ''));
        buffer = buffer.slice(index + 1);
      }
    },
    flush() {
      // 流结束时解码器里可能还压着半截字符：不 end() 就会连同最后一行一起丢掉。
      buffer += decoder.end();
      if (!buffer) return;
      onLine(buffer.replace(/\r$/, ''));
      buffer = '';
    },
  };
}

/**
 * 列出某个进程的全部后代（不含它自己）。
 *
 * 为什么要手工走一遍进程表：`child.kill()` 只给**直接子进程**发信号，而引擎跑的是
 * `pnpm install` / `nuxt typecheck` 这种「命令 → node → node」的多层结构。
 * 超时只杀掉 pnpm 的话，下面那层 node 还活着：它继续占着 `.nuxt/` 与端口，
 * 下一次运行就报「Another Nuxt dev server is already running」这类与真正原因无关的错。
 *
 * 为什么不用 `detached: true` + `process.kill(-pid)` 的进程组写法：那会让子进程离开
 * 当前终端的进程组，用户按 Ctrl-C 时信号只发给前台组 —— install 反而停不下来了。
 * 保留「同一个组」的语义，只在超时这一条路径上手工清后代。
 */
function descendantPids(rootPid) {
  if (!rootPid) return [];
  let table;
  try {
    // `ps` 是系统自带命令（macOS / Linux 都有），不属于「引入外部依赖」
    table = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', windowsHide: true });
  } catch {
    return [];
  }
  if (table.error || typeof table.stdout !== 'string') return [];

  const children = new Map();
  for (const line of table.stdout.split('\n')) {
    const [pidText, ppidText] = line.trim().split(/\s+/);
    const pid = Number(pidText);
    const ppid = Number(ppidText);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }

  const out = [];
  const queue = [rootPid];
  while (queue.length) {
    for (const kid of children.get(queue.shift()) ?? []) {
      out.push(kid);
      queue.push(kid);
    }
  }
  return out;
}

/**
 * 超时收尾：尽量把整棵进程树带走，而不是只 kill 直接子进程。
 *
 * @returns {boolean} 是否至少发出去一个信号（真的发不出去时调用方仍会照常记「已终止」，
 *   但日志里「没有残留」这句话就不再成立了）
 */
export function killTree(child) {
  if (!child || !child.pid) return false;
  if (process.platform === 'win32') {
    // Windows 没有进程组可杀；`taskkill /T` 是系统自带的能力，不是额外依赖。
    try {
      const result = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      if (!result.error) return true;
    } catch {
      /* 落到下面的单进程 kill */
    }
    try {
      child.kill();
      return true;
    } catch {
      return false;
    }
  }

  // 由深到浅：先断后代，父进程再退出时它们就不会被挂到 init 上。
  const kids = descendantPids(child.pid).reverse();
  let killed = false;
  for (const pid of kids) {
    try {
      process.kill(pid, 'SIGTERM');
      killed = true;
    } catch {
      /* 已经退出了 */
    }
  }
  try {
    child.kill('SIGTERM');
    killed = true;
  } catch {
    /* 已经退出了 */
  }
  return killed;
}

/**
 * 跑一条命令，等它结束。
 *
 * @param {string} bin
 * @param {string[]} args
 * @param {object} [options]
 * @param {string} [options.cwd]        工作目录
 * @param {object} [options.out]        事件出口（`{emit}`），给了就逐行转发
 * @param {number} [options.timeoutMs]  超时上限；0 表示不限。超时会 kill 子进程
 * @param {string} [options.label]      事件里显示的命令行（默认按 bin + args 拼）
 * @returns {Promise<{code: number, spawnError?: string, timedOut?: boolean, tail: string[]}>}
 *
 * 注意：这里**不抛异常**。调用方要的是「退出码 + 尾部输出」这类可判定的结果，
 * 抛异常会逼着每一处都写 try/catch，最后总有一处忘了。
 */
export function runCommand(bin, args, options = {}) {
  const { cwd = process.cwd(), out = null, timeoutMs = 0, label = null } = options;

  return new Promise((resolvePromise) => {
    const [command, commandArgs] = spawnSpec(bin, args);
    const display = label ?? `${bin} ${args.join(' ')}`;
    const tail = [];

    if (out) out.emit({ type: 'log', level: 'info', line: `$ ${display}` });

    let child;
    try {
      child = spawn(command, commandArgs, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
    } catch (err) {
      if (out) out.emit({ type: 'log', level: 'error', line: `无法启动 ${display}：${err.message}` });
      resolvePromise({ code: -1, spawnError: err.message, tail });
      return;
    }

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolvePromise(result);
    };

    const collect = (line) => {
      const trimmed = line.replace(/\s+$/, '');
      if (!trimmed) return;
      tail.push(trimmed);
      if (tail.length > TAIL_LINES) tail.shift();
      if (out) out.emit({ type: 'log', level: 'info', line: `  ${trimmed}` });
    };

    const stdout = lineReader(collect);
    const stderr = lineReader(collect);
    child.stdout?.on('data', (chunk) => stdout.push(chunk));
    child.stderr?.on('data', (chunk) => stderr.push(chunk));

    child.on('error', (err) => {
      if (out) out.emit({ type: 'log', level: 'error', line: `无法启动 ${display}：${err.message}` });
      finish({ code: -1, spawnError: err.message, tail });
    });

    child.on('close', (code) => {
      stdout.flush();
      stderr.flush();
      finish({ code: code ?? -1, tail });
    });

    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        // 整棵进程树，不只是直接子进程 —— 详见 killTree 的注释。
        const cleaned = killTree(child);
        if (out) {
          out.emit({
            type: 'log',
            level: 'error',
            line: `${display} 超时（${Math.round(timeoutMs / 1000)} 秒），已终止${cleaned ? '' : '（未能发出终止信号，可能仍有残留进程）'}`,
          });
        }
        finish({ code: -1, timedOut: true, tail });
      }, timeoutMs);
      // 计时器不该拖住进程退出
      if (typeof timer.unref === 'function') timer.unref();
    }
  });
}
