/**
 * Cursor как движок фонового агента шины: `agent -p --force --output-format stream-json` в каталоге агента.
 * Флаги и поток - Cursor CLI 2026 (modes ask/plan, --stream-partial-output, usage в result; сверено Dec 2026).
 * Отличия от claude, которые Bus Cursor обходит:
 *   - нет --agent: роль и задание едут файлом в каталоге агента, в аргумент - короткое «прочитай файл» (кавычки и лимит командной строки Windows);
 *   - вброса посреди headless-хода нет (`/btw` есть только в интерактивном CLI) - сообщение ждёт следующего круга в inbox;
 *   - usage в result (inputTokens/…) с CLI ~2026; если поля нет - оценка по промпту + тексту/тулам (≈4 символа на токен);
 *   - модель для биллинга: явный --model id → пул API; Auto в форме → --model auto (пул Auto), как в IDE.
 *     Без --model CLI НЕ равен Auto: подставляет дефолт аккаунта и списывает API - поэтому auto передаём явно.
 *     Имя из потока при Auto - кого Router выбрал; в расход пишем Auto, routed - в подсказку;
 *   - --resume по id из system/init (сессии на диске официально не описаны заранее).
 * Возвращает то же, что wake.runClaude: { ok, ms, tokens, context, window, usage, cost, reason, report, sessionId, model }.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { killTree, writeAtomic } = require('./fsx.js');

const CURSOR_CMD = process.env.BUS_CURSOR_CMD || ''; // подменяют тесты; пусто - agent или cursor-agent из PATH (command())
// --trust: без него headless отказывает в каталоге, которому Cursor ещё не доверял (проект, ни разу не открытый в IDE, домашняя папка);
// --approve-mcps - MCP в фоне без вопроса, как bypassPermissions у claude.
// --stream-partial-output - thinking/delta и куски текста по мере хода (CLI 2026).
// readonly (служебные задачи UI) - --mode ask без --force: править нечего (--mode plan тоже read-only, но ask ближе к «ответь/сжми»)
const ARGS = ['-p', '--force', '--trust', '--approve-mcps', '--output-format', 'stream-json', '--stream-partial-output'];
const READONLY_ARGS = ['-p', '--trust', '--mode', 'ask', '--output-format', 'stream-json', '--stream-partial-output'];
const PROMPT_TTL_MS = 3 * 60 * 60 * 1000; // дольше запуск не живёт (таймаут до 120 мин) - старше этого файл промпта остался от снятого stop-ом
const FIRST_EVENT_MS = Number(process.env.BUS_WAKE_FIRST_EVENT_MS) || 60 * 1000;
const EXIT_WAIT_MS = 15 * 1000;
// Агент вышел, а его вывод держит открытым отвязавшийся потомок (postgres, dev-сервер, раннер разбуженного агента):
// close не придёт, пока тот жив. Дочитываем хвост и закрываем трубы сами
const EXIT_DRAIN_MS = 3 * 1000;
const SESSION_ID = /^[0-9a-zA-Z-]{8,64}$/;
const RUN_ID = /^[0-9a-z]{4,20}-[0-9a-z]{2,10}$/;
const CHARS_PER_TOKEN = 4;
const LIVE_TEXT = 400;
const USAGE_EVERY_MS = 2000;

const oneLine = (text, max) => {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

function shortPath(value, cwd) {
  const text = String(value || '');
  if (!cwd || !path.isAbsolute(text)) return text;
  const rel = path.relative(cwd, text);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : text;
}

// tool_call: { readToolCall: { args: { path } } } → «read src/app.js». Имена, кроме read и write из доков, не сверены - неизвестные идут как есть
const TOOL_ARG = ['path', 'command', 'pattern', 'query', 'url', 'glob', 'globPattern'];
function toolLine(call, cwd) {
  const key = Object.keys(call || {})[0] || '';
  const name = key.replace(/ToolCall$/, '') || '?';
  const args = (call[key] && call[key].args) || {};
  const field = TOOL_ARG.find((k) => typeof args[k] === 'string' && args[k]);
  if (!field) return name;
  const arg = field === 'path' ? shortPath(args[field], cwd) : args[field].slice(0, 80);
  return `${name} ${arg}`;
}

/**
 * Событие потока → строки живого хода [{ at, kind, text }].
 * Текст assistant сюда не кладём: при --stream-partial-output он приходит по слогам/буквам -
 * его копит и склеивает run() (иначе в UI «Ф о р м и р у ю»).
 */
function liveEntries(e, cwd) {
  if (!e || typeof e !== 'object') return [];
  const at = Date.now();
  if (e.type === 'tool_call' && e.subtype === 'started' && e.tool_call) {
    return [{ at, kind: 'tool', text: oneLine(toolLine(e.tool_call, cwd), LIVE_TEXT) }];
  }
  return [];
}

/** Пора ли сбросить накопленный кусок текста в живой ход (не по буквам). */
function shouldFlushSpeech(pending, force) {
  if (force) return Boolean(String(pending || '').trim());
  const text = String(pending || '');
  if (text.length >= LIVE_TEXT - 20) return true;
  if (text.length >= 72 && /[.!?…:;]\s*$/.test(text)) return true;
  if (text.length >= 96 && /\s/.test(text)) return true;
  return false;
}

const textOf = (e) => (e.message.content || []).filter((b) => b && b.type === 'text').map((b) => String(b.text || '')).join('');

/**
 * Промпт - файлом в <каталог>/.cursor/bus-cursor/prompts/: каталог агента Cursor читает без вопросов, а .cursor/bus-cursor/ уже в .git/info/exclude.
 * Роль идёт первой - у Cursor нет --agent, её кладёт шина. → { file, arg } - arg в кавычках для командной строки.
 */
function promptFile(cwd, text, role) {
  const dir = path.join(cwd, '.cursor', 'bus-cursor', 'prompts');
  fs.mkdirSync(dir, { recursive: true });
  // stop убивает раннер вместе с Cursor - свой файл он не убрал; подметаем брошенные при следующем запуске
  for (const name of fs.readdirSync(dir)) {
    try {
      const old = path.join(dir, name);
      if (Date.now() - fs.statSync(old).mtimeMs > PROMPT_TTL_MS) fs.rmSync(old, { force: true });
    } catch {
      // файл заняли или уже убрали - не наше дело
    }
  }
  const file = path.join(dir, `${Date.now().toString(36)}-${process.pid}-${Math.random().toString(36).slice(2, 6)}.md`);
  const head = role ? ['# Твоя роль', '', role.trim(), '', '# Задание', ''] : [];
  fs.writeFileSync(file, [...head, text].join('\n'), 'utf8');
  const rel = path.relative(cwd, file).split(path.sep).join('/');
  return { file, arg: `"Прочитай файл ${rel} целиком и выполни задание из него. Файл одноразовый, не правь и не удаляй его."` };
}

/**
 * Один фоновый запуск Cursor. role - текст роли субагента (без frontmatter); у безымянной сессии и при resume - пусто.
 * Параметры и итог - как у wake.runClaude; btw и settings не поддерживаются и молча не используются.
 */
function run({ cwd, agent = null, role = '', model = null, prompt: text, timeoutMs, resume = null, onStart = null, onLive = null, onContext = null, runId = '', readonly = false }) {
  const { spawn } = require('child_process');
  return new Promise((resolve) => {
    const started = Date.now();
    const { file, arg } = promptFile(cwd, text, resume ? '' : role);
    const promptBytes = (() => {
      try { return fs.statSync(file).size; } catch { return Buffer.byteLength(String(text || ''), 'utf8'); }
    })();
    // Как в IDE: конкретная модель → --model id (пул API); Auto → явный --model auto (пул Auto).
    // Без флага CLI НЕ равен Auto: подставляет дефолт аккаунта (часто Opus) и списывает API.
    const requested = typeof model === 'string' && model.trim() ? model.trim() : '';
    const cliModel = requested || 'auto';
    const billingModel = requested || 'Auto';
    const finishEarly = (reason) => {
      fs.rmSync(file, { force: true });
      resolve({ ok: false, ms: Date.now() - started, tokens: 0, context: 0, window: 0, usage: { tokens: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, cost: 0, reason, report: '', sessionId: '', model: billingModel });
    };
    const cmd = resolveCommand();
    if (!cmd) return finishEarly(missingHint());
    const resumeArg = resume && SESSION_ID.test(resume) ? ['--resume', resume] : [];
    const args = [...(readonly ? READONLY_ARGS : ARGS), ...resumeArg, '--model', `"${cliModel}"`, arg];
    // CLAUDECODE снимаем: раннер могли поднять из сессии Claude, а по этой переменной send решает, что чат сам поднимет агента (wake:).
    // BUS_ORCHESTRATOR не ставим: роль оркестратора headless-задаче кладёт в промпт сам вызывающий (role), хук sessionStart её не дублирует
    const env = { ...process.env, BUS_WAKE: '1', TG_LISTENER_RUN: '1', BUS_RUN: agent && RUN_ID.test(runId) ? `${agent}:${runId}` : '', BUS_ORCHESTRATOR: '' };
    delete env.CLAUDECODE;
    // Ярлык Bus Cursor мог стартовать до установки CLI - каталог бинарника дописываем в PATH на этот запуск
    if (path.isAbsolute(cmd)) {
      const dir = path.dirname(cmd);
      env.PATH = `${dir}${path.delimiter}${env.PATH || ''}`;
    }
    const child = spawn(`${shellQuote(cmd)} ${args.join(' ')}`, { cwd, shell: true, windowsHide: true, env });
    let tail = '';
    let stderr = '';
    let buffer = '';
    let contentChars = 0; // текст и тулы хода - не весь JSON stream (иначе ≈ток. раздуваются в 2–3 раза)
    let timedOut = false;
    let silent = false;
    let sessionId = '';
    let final = null;
    let lastText = '';
    let routedModel = ''; // кого Router взял при Auto - только для подсказки, биллинг = billingModel
    let reported = 0;
    let thought = ''; // thinking/delta приходит по кусочку - строка уходит в живой ход на completed или по длине
    let spoken = ''; // текст assistant при stream-partial - копим, не пишем по слогам
    let spokenShown = 0; // сколько символов spoken уже ушло в live
    const flushThought = () => {
      const text = oneLine(thought, LIVE_TEXT);
      thought = '';
      if (text && onLive) onLive({ at: Date.now(), kind: 'think', text });
    };
    const flushSpoken = (force = false) => {
      const pending = spoken.slice(spokenShown);
      if (!shouldFlushSpeech(pending, force)) return;
      let chunk = pending;
      if (chunk.length > LIVE_TEXT) {
        const cut = chunk.lastIndexOf(' ', LIVE_TEXT);
        chunk = chunk.slice(0, cut > 48 ? cut : LIVE_TEXT);
      }
      spokenShown += chunk.length;
      // не отставать от пробелов/переносов, которые «съели» oneLine
      while (spokenShown < spoken.length && /\s/.test(spoken[spokenShown])) spokenShown += 1;
      const text = oneLine(chunk, LIVE_TEXT);
      if (text && onLive) onLive({ at: Date.now(), kind: 'text', text });
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    const kill = (flag) => () => {
      if (flag === 'timeout') timedOut = true;
      if (flag === 'silent') silent = true;
      killTree(child.pid);
    };
    const timers = [setTimeout(kill('timeout'), timeoutMs)];
    const firstEvent = setTimeout(kill('silent'), FIRST_EVENT_MS);
    const estimate = () => Math.round((promptBytes + contentChars) / CHARS_PER_TOKEN);
    /** Сырой usage из result CLI (camelCase) → формат wake; нет полей - оценка. */
    const usageOf = (raw) => {
      if (!raw || typeof raw !== 'object') {
        return { tokens: estimate(), input: 0, cacheWrite: 0, cacheRead: 0, output: 0, estimated: true };
      }
      const input = Number(raw.inputTokens ?? raw.input_tokens) || 0;
      const output = Number(raw.outputTokens ?? raw.output_tokens) || 0;
      const cacheWrite = Number(raw.cacheWriteTokens ?? raw.cache_creation_input_tokens) || 0;
      const cacheRead = Number(raw.cacheReadTokens ?? raw.cache_read_input_tokens) || 0;
      const reasoning = Number(raw.reasoningTokens ?? raw.reasoning_tokens) || 0;
      if (!input && !output && !cacheWrite && !cacheRead && !reasoning) {
        return { tokens: estimate(), input: 0, cacheWrite: 0, cacheRead: 0, output: 0, estimated: true };
      }
      // Как у claude: «вес» подъёма = input + cacheWrite + output; reasoning учитываем в output-части веса
      const tokens = input + cacheWrite + output + reasoning;
      return { tokens, input, cacheWrite, cacheRead, output: output + reasoning, estimated: false };
    };
    const usage = () => usageOf(null);
    const report = (force = false) => {
      if (!onContext || (!force && Date.now() - reported < USAGE_EVERY_MS)) return;
      reported = Date.now();
      onContext({ tokens: 0, window: 0, usage: usage(), model: billingModel, ...(routedModel && routedModel !== billingModel ? { routed: routedModel } : {}) });
    };
    const noteRouted = (value) => {
      const name = String(value || '').trim();
      if (name && !routedModel) routedModel = name.slice(0, 60);
    };

    function onEvent(e) {
      clearTimeout(firstEvent);
      if (!sessionId && SESSION_ID.test(String(e.session_id || ''))) {
        sessionId = e.session_id;
        if (onStart) onStart(sessionId);
      }
      if (e.type === 'system' && e.subtype === 'init') noteRouted(e.model);
      if (e.type === 'assistant' && e.message) {
        noteRouted(e.message.model);
        const body = textOf(e);
        if (body) {
          contentChars += body.length;
          spoken += body;
          lastText = spoken.trim();
          flushSpoken(false);
        }
        if (Array.isArray(e.message.content)) {
          for (const b of e.message.content) {
            if (b && b.type === 'tool_use') contentChars += Buffer.byteLength(JSON.stringify(b.input || {}), 'utf8');
          }
        }
        report();
        return; // текст уже в spoken - не через liveEntries (иначе слоги по строкам)
      }
      if (e.type === 'tool_call' && e.tool_call) contentChars += Buffer.byteLength(JSON.stringify(e.tool_call), 'utf8');
      if (e.type === 'thinking') {
        flushSpoken(true);
        if (e.subtype === 'delta' && typeof e.text === 'string') {
          thought += e.text;
          if (thought.length >= LIVE_TEXT - 20) flushThought();
        } else if (e.subtype === 'completed') flushThought();
        return;
      }
      flushSpoken(true);
      if (thought) flushThought();
      if (onLive) for (const entry of liveEntries(e, cwd)) onLive(entry);
      report();
      if (e.type !== 'result') return;
      noteRouted(e.model);
      final = e;
      timers.push(setTimeout(kill(), EXIT_WAIT_MS)); // -p выходит сам после итога; не вышел - добиваем
    }

    child.stdout.on('data', (chunk) => {
      tail = (tail + chunk).slice(-2000);
      buffer += chunk;
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        try {
          if (line) onEvent(JSON.parse(line));
        } catch {
          // не JSON - причиной станет хвост вывода
        }
      }
    });
    child.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-4000)));
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      [...timers, firstEvent].forEach((t) => clearTimeout(t));
      fs.rmSync(file, { force: true });
      report(true);
      resolve(result);
    };
    child.on('error', (e) => finish({ ok: false, ms: Date.now() - started, tokens: 0, context: 0, window: 0, usage: usage(), cost: 0, reason: /ENOENT|not found/i.test(e.message) ? missingHint() : `Cursor (${cmd}) не запустился: ${e.message}`, report: '', sessionId, model: billingModel, ...(routedModel && routedModel !== billingModel ? { routed: routedModel } : {}) }));
    child.on('exit', (code) => {
      setTimeout(() => {
        if (done) return;
        child.stdout.destroy();
        child.stderr.destroy();
        complete(code);
      }, EXIT_DRAIN_MS);
    });
    child.on('close', (code) => complete(code));
    function complete(code) {
      if (done) return;
      if (!final && buffer.trim()) {
        try {
          const last = JSON.parse(buffer);
          if (last.type === 'result') final = last;
        } catch {
          // не JSON
        }
      }
      const result = final || {};
      noteRouted(result.model);
      flushSpoken(true);
      if (thought) flushThought();
      // result.result у Cursor - склейка всех реплик хода; при stream-partial lastText = накопленный spoken
      const text = (spoken.trim() || lastText || (typeof result.result === 'string' ? result.result.trim() : '')).slice(-2000);
      const ok = !timedOut && !silent && Boolean(final) && !result.is_error;
      const raw = (stderr || (result.is_error ? text : '') || tail).trim().slice(-200);
      const detail = stderr || raw;
      const why = timedOut
        ? `таймаут ${Math.round(timeoutMs / 1000)} с`
        : silent
          ? `Cursor молчит ${Math.round(FIRST_EVENT_MS / 1000)} с - не залогинен (agent login) или сменился формат потока`
          : /Authentication required|CURSOR_API_KEY|GROK_BUILD_API_KEY|not logged in|unauthorized/i.test(detail)
            ? `Cursor CLI не залогинен. В PowerShell: agent login   затем перезапусти Bus Cursor.`
            : missingFromOutput(detail, code)
              ? missingHint()
              : `Cursor вернул ошибку (код ${code}): ${raw || 'пустой ответ'}`;
      const spent = usageOf(result.usage);
      const context = spent.estimated ? 0 : spent.input + spent.cacheWrite + spent.cacheRead;
      finish({
        ok, ms: Date.now() - started, tokens: spent.tokens, context, window: 0, usage: spent, cost: 0,
        reason: ok ? '' : why, report: text, sessionId, model: billingModel,
        ...(routedModel && routedModel !== billingModel ? { routed: routedModel } : {}),
      });
    }
    child.stdin.on('error', () => {});
    child.stdin.end();
  });
}

/** Команда есть в PATH? Для выбора движка по умолчанию и имени команды Cursor. */
const seen = new Map();
function installed(cmd) {
  if (seen.has(cmd)) return seen.get(cmd);
  const { spawnSync } = require('child_process');
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8', windowsHide: true });
  const found = r.status === 0 && Boolean(String(r.stdout || '').trim());
  seen.set(cmd, found);
  return found;
}

/** Типичные пути установщика Cursor CLI (ярлык Bus Cursor часто стартует без обновлённого PATH). */
function knownBins(env = process.env) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const local = env.LOCALAPPDATA || (process.platform === 'win32' ? path.join(home, 'AppData', 'Local') : '');
  if (process.platform === 'win32') {
    return [
      path.join(local, 'cursor-agent', 'agent.cmd'),
      path.join(local, 'cursor-agent', 'cursor-agent.cmd'),
      path.join(home, '.local', 'bin', 'agent.exe'),
      path.join(home, '.local', 'bin', 'agent.cmd'),
      path.join(home, '.local', 'bin', 'cursor-agent.exe'),
    ];
  }
  return [
    path.join(home, '.local', 'bin', 'agent'),
    path.join(home, '.local', 'bin', 'cursor-agent'),
  ];
}

/** → путь или имя команды Cursor CLI, '' если не найден. */
function resolveCommand(env = process.env) {
  if (CURSOR_CMD) return CURSOR_CMD;
  if (installed('agent')) return 'agent';
  if (installed('cursor-agent')) return 'cursor-agent';
  for (const bin of knownBins(env)) {
    try {
      if (bin && fs.existsSync(bin)) return bin;
    } catch {
      // нет доступа - следующий кандидат
    }
  }
  return '';
}

const missingHint = () => (process.platform === 'win32'
  ? `Cursor CLI (agent) не установлен или не в PATH. В PowerShell: irm 'https://cursor.com/install?win32=true' | iex   затем agent login. Перезапусти Bus Cursor.`
  : `Cursor CLI (agent) не установлен или не в PATH. В терминале: curl https://cursor.com/install -fsS | bash   затем agent login. Перезапусти Bus Cursor.`);

/** stderr cmd.exe про «не является командой» (в т.ч. кракозябры OEM) → подсказка про установку. */
function missingFromOutput(stderr, code) {
  const text = String(stderr || '');
  // Не путать с «Authentication required… run agent login» - там тоже слово agent
  if (/Authentication required|CURSOR_API_KEY|GROK_BUILD_API_KEY|agent login|not logged in|unauthorized/i.test(text)) return false;
  if (/not recognized|is not recognized|command not found|не является|ENOENT/i.test(text)) return true;
  // Windows OEM: «не является внутренней…» часто приходит кракозябрами; код 1 и мгновенный выход с «agent» в тексте
  if (process.platform === 'win32' && code === 1 && /agent/i.test(text) && text.length < 500) return true;
  return false;
}

const shellQuote = (cmd) => (cmd === 'agent' || cmd === 'cursor-agent' ? cmd : `"${String(cmd).replace(/"/g, '')}"`);

// Установщик Cursor ставит agent и cursor-agent; PATH мог не подхватиться у ярлыка - смотрим и известные папки
const command = () => resolveCommand() || 'agent';
const available = () => Boolean(resolveCommand());

/** Причина похожа на сбой входа CLI (не «агент занят»). */
function isAuthFailure(reason) {
  return /не залогинен|Authentication required|agent login|CURSOR_API_KEY|не установлен или не в PATH|Not logged in/i.test(String(reason || ''));
}

/**
 * Статус входа Cursor CLI (`agent about`).
 * → { ok, loggedIn, email, reason, available }
 */
function authStatus() {
  const cmd = resolveCommand();
  if (!cmd) {
    return { ok: false, loggedIn: false, email: '', available: false, reason: missingHint() };
  }
  const { spawnSync } = require('child_process');
  const line = `${shellQuote(cmd)} about`;
  const r = spawnSync(line, {
    shell: true, encoding: 'utf8', windowsHide: true, timeout: 20000,
    env: { ...process.env },
  });
  const text = `${r.stdout || ''}\n${r.stderr || ''}`;
  const m = /User Email\s+(.+)/i.exec(text);
  const email = m ? m[1].trim() : '';
  const loggedIn = Boolean(email) && !/^Not logged in$/i.test(email);
  return {
    ok: true,
    loggedIn,
    email: loggedIn ? email : '',
    available: true,
    reason: loggedIn ? '' : `Cursor CLI не залогинен. Нажми «Восстановить соединение» или в PowerShell: agent login.`,
  };
}

/**
 * Открыть браузерный `agent login` в отдельном процессе.
 * → { ok }
 */
function startLogin() {
  const cmd = resolveCommand();
  if (!cmd) throw new Error(missingHint());
  const { spawn } = require('child_process');
  const bin = path.isAbsolute(cmd) ? cmd : (process.platform === 'win32'
    ? (knownBins().find((p) => fs.existsSync(p)) || cmd)
    : cmd);
  const child = spawn(bin, ['login'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
    shell: process.platform === 'win32',
    env: { ...process.env },
  });
  child.on('error', () => {});
  child.unref();
  return { ok: true };
}

// ---------- Cursor IDE как оркестратор: хуки и правило ----------

const CURSOR_HOME = process.env.BUS_CURSOR_HOME || path.join(os.homedir(), '.cursor'); // подменяют тесты
const HOOKS_FILE = path.join(CURSOR_HOME, 'hooks.json');
const BUS_JS = path.join(__dirname, 'bus.js').split(path.sep).join('/');
const HOOK_MARK = 'skills/bus-cursor/scripts/bus.js';
const RULE = path.join('.cursor', 'rules', 'bus-cursor.mdc');
const present = () => fs.existsSync(CURSOR_HOME);

/**
 * Хуки шины в ~/.cursor/hooks.json. У Cursor нет хука, который добавит текст к промпту (beforeSubmitPrompt только блокирует), поэтому:
 * sessionStart - роль оркестратора и входящие; postToolUse - входящие посреди хода; stop - пришло за ход: followup_message, Cursor сам
 * отправит его следующим сообщением (не больше loop_limit раз подряд). Путь к bus.js абсолютный - файл вне репо, пишется при установке;
 * переехал скилл - наша запись переписывается. → true, если файл правился; Cursor не стоит - false.
 */
const CURSOR_HOOKS = [
  ['sessionStart', 'orchestrator --hook --cursor'],
  ['postToolUse', 'inbox --hook --cursor'],
  ['stop', 'inbox --hook --cursor --stop'],
];
function ensureHooks() {
  if (!present()) return false;
  let data = {};
  if (fs.existsSync(HOOKS_FILE)) {
    try {
      data = JSON.parse(fs.readFileSync(HOOKS_FILE, 'utf8'));
    } catch {
      throw new Error(`не трогаю ${HOOKS_FILE}: там невалидный JSON`);
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`не трогаю ${HOOKS_FILE}: там не объект`);
  data.version = data.version || 1;
  data.hooks = data.hooks && typeof data.hooks === 'object' ? data.hooks : {};
  let changed = false;
  for (const [event, args] of CURSOR_HOOKS) {
    const command = `node "${BUS_JS}" ${args}`;
    const list = Array.isArray(data.hooks[event]) ? data.hooks[event] : [];
    const ours = list.filter((h) => h && String(h.command || '').includes(HOOK_MARK) && String(h.command).endsWith(args));
    if (ours.length === 1 && ours[0].command === command) continue;
    data.hooks[event] = [...list.filter((h) => !ours.includes(h)), { command }];
    changed = true;
  }
  if (!changed) return false;
  fs.mkdirSync(CURSOR_HOME, { recursive: true });
  writeAtomic(HOOKS_FILE, JSON.stringify(data, null, 2) + '\n');
  return true;
}

/**
 * Правило проекта .cursor/rules/bus-cursor.mdc: хуки кладут входящие только на старте чата и после вызова инструмента - пришедшее,
 * пока чат простаивал, агент увидит, лишь позвав inbox. Файл личный, как .cursor/bus-cursor/: в .git/info/exclude (exclude - bus.excludeLocal).
 * Руками поправленное не переписываем. → true, если файл создан.
 */
function ensureRule(root, exclude = null) {
  if (!present() || !root) return false;
  const file = path.join(root, RULE);
  if (fs.existsSync(file)) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    '---',
    'description: Bus Cursor - входящие от агентов и пользователя из UI',
    'alwaysApply: true',
    '---',
    '',
    `Проект подключён к Bus Cursor. Это правило - для чата оркестратора в Cursor IDE: в начале каждого хода, до ответа, выполни \`node "${BUS_JS}" inbox\` - пришедшее покажет, пустой ящик ответит «Входящих нет.». Тебя поднял Bus Cursor в фоне (в промпте есть роль с блоком «Шина» и --as) - правило не твоё: читай только свой ящик через --as.`,
    'Блок «[bus] …» в контексте - те же входящие, повторно inbox ради них не зови. TASK выполни, на QUESTION ответь, DONE учти - ответ отправителю и остальное - по скиллу bus-cursor.',
    'Строки `wake:` в выводе send здесь не бывает: субагентов Bus Cursor поднимает сама в фоне, ответ придёт во входящие.',
    '',
  ].join('\n'));
  if (exclude) exclude(root, RULE.split(path.sep).join('/'), RULE);
  return true;
}

module.exports = {
  run, liveEntries, toolLine, promptFile, shouldFlushSpeech, installed, available, command, resolveCommand, knownBins,
  missingHint, missingFromOutput, isAuthFailure, authStatus, startLogin,
  CURSOR_HOME, HOOKS_FILE, present, ensureHooks, ensureRule,
};
