/**
 * /api/wizard/init 的调度器 —— 只做两件事：把选择交给引擎、把引擎的输出转给浏览器。
 *
 * 这个文件里**不允许出现任何仓库内文件的改动**：删除、生成、改写全部由 `scripts/init.mjs` 完成。
 * 理由是「可复现 + 可审计」—— 界面上能做的事，命令行必须能做，而且必须是同一条代码路径。
 * 一旦接口自己动文件，就出现了第二条路径，从此「界面初始化」与「CLI 初始化」会慢慢分叉。
 * （唯一的例外是它**自己**在系统临时目录里建的那个工作目录，见 cleanupTempDir / sweepTempDirs。）
 *
 * 另一条纪律：**客户端断开不杀引擎。** 初始化在删除阶段被打断会留下半删状态，
 * 比「用户看不到进度」严重得多。断开后引擎继续跑，进度由锁文件承载，
 * 重新打开页面用 /api/wizard/status 就能看到它卡在哪一步。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { H3Event } from 'h3';
import type { Selection } from '#shared/wizard/types';

const ENGINE_RELATIVE = ['scripts', 'init.mjs'];

/** 兜底上限：安装阶段卡住时不能让连接与引擎一起悬着。 */
const MAX_RUNTIME_MS = 30 * 60 * 1000;

/** 心跳间隔。某些反向代理/IDE 端口转发在 30 秒静默后掐断连接，注释帧的成本可以忽略。 */
const HEARTBEAT_MS = 15_000;

/** 本模块在系统临时目录里建的工作目录前缀，必须与 sweepTempDirs 的匹配规则一致。 */
const TEMP_PREFIX = 'nuxt-shuttle-init-';

/**
 * 过期工作目录的判定时长。失败的初始化**故意**保留目录：锁文件里记着 events.jsonl 的路径，
 * 刷新后的进度页要靠它回看失败原因。但保留不等于永远保留 —— 一天前的失败日志没人再看，
 * 留着只会让系统临时目录慢慢涨。24 小时给用户留足复查窗口。
 */
const TEMP_TTL_MS = 24 * 60 * 60 * 1000;

/** 单次清扫最多删几个目录：系统临时目录可能很大，不能为清理而阻塞首个请求。 */
const TEMP_SWEEP_LIMIT = 20;

/** 每个进程只扫一次。初始化不是高频操作，没必要每建一个目录就扫一遍。 */
let sweptTempDirs = false;

/**
 * 成功收尾时删掉自己的工作目录。
 *
 * 为什么不无条件删：失败时锁文件指向这里的 events.jsonl，删了就等于把失败原因丢了 ——
 * 而「刷新后还能看到卡在哪一步」正是 /status 存在的理由。成功时锁已被引擎删除，
 * 没有人再会读这个文件，留着就是纯垃圾。
 * 删除失败不回报：临时目录清不掉不影响初始化结果，报出来只会让用户以为踩到了 bug。
 */
async function cleanupTempDir(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    // 目录被别的进程占着（Windows 上常见）就留给 sweepTempDirs 下次处理
  }
}

/**
 * 清扫一天前遗留的工作目录。
 *
 * 只认 TEMP_PREFIX 开头、且 mtime 超过 TEMP_TTL_MS 的目录：正在跑的初始化目录是新建的，
 * mtime 一定很新，不会误删；用户自己放在临时目录里的东西不匹配前缀，完全不碰。
 * 单次上限 TEMP_SWEEP_LIMIT 个，超出的留给下一次进程启动。
 */
async function sweepTempDirs(): Promise<void> {
  if (sweptTempDirs) return;
  sweptTempDirs = true;
  const base = tmpdir();
  let names: string[];
  try {
    names = await readdir(base);
  } catch {
    return;
  }
  const cutoff = Date.now() - TEMP_TTL_MS;
  let removed = 0;
  for (const name of names) {
    if (removed >= TEMP_SWEEP_LIMIT) return;
    if (!name.startsWith(TEMP_PREFIX)) continue;
    const dir = join(base, name);
    try {
      const info = await stat(dir);
      if (!info.isDirectory() || info.mtimeMs > cutoff) continue;
      await rm(dir, { recursive: true, force: true });
      removed += 1;
    } catch {
      // 正被别的进程使用 / 已消失：都不是错误，跳过
    }
  }
}

/**
 * 把字节流切成行。
 *
 * 为什么不能直接 `chunk.split('\n')`：一个 JSON 行完全可能被 TCP 分片切成两半，
 * 那样会解析出两个残缺对象，前端拿到的是「日志乱码」而不是报错 —— 极难定位。
 *
 * 为什么调用方必须先 `setEncoding('utf8')`：管道的分块是按**字节**切的，一个汉字的
 * 三个字节完全可能横跨两块。逐块 `String(chunk)` 会在切点各吐一个 U+FFFD，进度面板
 * 就把「安装中：依赖」显示成「安装\uFFFD\uFFFD\uFFFD：依赖」—— 引擎日志全是中文，
 * 装到一半必然踩到。`setEncoding` 让 Readable 内部用 StringDecoder 攒住不完整的字节，
 * 切点再也不会落在字符中间。（`scripts/lib/proc.mjs` 的同一类问题已由 A24 钉过，
 * 这是它的第二份副本，A27 钉着。）
 */
function lineReader(onLine: (line: string) => void): (chunk: string) => void {
  let buffer = '';
  return (chunk: string) => {
    buffer += chunk;
    for (let index = buffer.indexOf('\n'); index !== -1; index = buffer.indexOf('\n')) {
      onLine(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
    }
  };
}

export async function streamInit(event: H3Event, { selection }: { selection: Selection }): Promise<void> {
  const root = process.cwd();
  const enginePath = join(root, ...ENGINE_RELATIVE);

  if (!existsSync(enginePath)) {
    throw createError({
      statusCode: 500,
      statusMessage: `找不到初始化引擎 ${ENGINE_RELATIVE.join('/')}，仓库可能已经被初始化过`,
    });
  }

  // 选择写进系统临时目录：仓库此刻正在被改写，不适合再往里放中间文件。
  // 事件日志（--log-file）放在同一个临时目录：引擎把 tee 的路径记进锁文件，
  // /api/wizard/status 就能从锁里找到它 —— 刷新后重进的进度页才看得到完整日志。
  // 顺手清掉一天前的遗留目录（失败保留的那些），避免临时目录无限增长。
  await sweepTempDirs();
  const dir = await mkdtemp(join(tmpdir(), TEMP_PREFIX));
  const selectionFile = join(dir, 'selection.json');
  const logFile = join(dir, 'events.jsonl');
  await writeFile(selectionFile, JSON.stringify(selection, null, 2), 'utf8');

  const res = event.node.res;

  setResponseHeaders(event, {
    'content-type': 'text/event-stream; charset=utf-8',
    // no-cache 是 SSE 的老规矩（别让中间层直接回放旧流），no-store 与另外三个接口对齐：
    // 一条进度流没有任何「可以留着以后用」的版本，缓存它只会让下一次初始化看到上一次的日志。
    'cache-control': 'no-cache, no-store, no-transform',
    'connection': 'keep-alive',
    // 反向代理默认会缓冲响应体。缓冲会把「实时进度」变成「结束后一次性出现」，
    // 而那正好毁掉进度面板的全部意义。
    'x-accel-buffering': 'no',
  });
  // flushHeaders 之后 res.headersSent 为真，h3 便不会再尝试写第二个响应体。
  res.flushHeaders?.();

  const send = (payload: unknown): void => {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    } catch {
      // 客户端已断开。吞掉写入错误，**不**因此终止引擎。
    }
  };

  /** 引擎按 --json-lines 输出；非 JSON 行（引擎的兜底 console 输出）降级成 log 事件，不能让前端解析炸掉。 */
  const sendLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      send(JSON.parse(trimmed));
    } catch {
      send({ type: 'log', level: 'info', line: trimmed });
    }
  };

  // shell 为 false、参数走数组：deps 已在服务端过白名单，但任何用户可控值都不该经过 shell 解析。
  const child = spawn(
    process.execPath,
    [enginePath, '--selection', selectionFile, '--log-file', logFile, '--json-lines'],
    {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );

  const stdoutReader = lineReader(sendLine);
  const stderrReader = lineReader((line) => {
    const trimmed = line.trim();
    if (trimmed) send({ type: 'log', level: 'error', line: trimmed });
  });

  // 先声明编码、再挂 reader：这样 data 事件给出的字符串一定是完整字符，
  // 不会在多字节字符的中间裂开（见 lineReader 的注释；A27 钉着这条顺序）。
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', stdoutReader);
  child.stderr?.on('data', stderrReader);

  const heartbeat = setInterval(() => {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(': ping\n\n');
    } catch {
      // 断开即忽略
    }
  }, HEARTBEAT_MS);

  const timeout = setTimeout(() => {
    send({
      type: 'error',
      stage: 'timeout',
      message: `初始化超过 ${Math.round(MAX_RUNTIME_MS / 60_000)} 分钟仍未结束，已向引擎发送终止信号；请查看模板根目录的锁文件了解卡在哪一步`,
    });
    child.kill();
  }, MAX_RUNTIME_MS);

  let finished = false;
  let resolveStream: () => void = () => {};
  const streamDone = new Promise<void>((resolve) => {
    resolveStream = resolve;
  });

  /**
   * 收尾只允许发生一次。
   *
   * 'error'（引擎根本没起来）与 'close'（正常结束）都可能先到：spawn 失败时 Node 只保证
   * 发 'error'，不保证后面还有 'close'。若只在 close 里收尾，那种情况下这条 SSE 会一直挂着，
   * 前端永远等不到终态，用户看到的是「进度条停在那里」而不是「初始化没启动起来」。
   */
  const finish = (code: number, signal: string | null): void => {
    if (finished) return;
    finished = true;
    clearInterval(heartbeat);
    clearTimeout(timeout);
    // 引擎可能在最后一行没有换行符，收尾时必须补一次
    stdoutReader('\n');
    send({ type: 'exit', code, signal });
    if (!res.writableEnded) res.end();
    // 成功时锁已被引擎删掉，没有人再读这份日志；失败时保留它给 /status 回看原因。
    if (code === 0) void cleanupTempDir(dir);
    resolveStream();
  };

  child.on('error', (err) => {
    send({ type: 'error', stage: 'spawn', message: `无法启动初始化引擎：${err.message}` });
    finish(-1, null);
  });

  child.on('close', (code, signal) => finish(code ?? -1, signal ?? null));

  await streamDone;
}
