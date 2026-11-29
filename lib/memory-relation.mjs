// Local, deliberately partial relation rules. `unknown` leaves the legacy policy
// alone; `distinct` is a veto, not merely a low similarity score.
function clean(text) {
  if (typeof text !== 'string' || text.length > 2048) return '';
  return text.trim().replace(/。$/, '').trimEnd();
}

// Keep the full text on both sides of the changed modal. In particular, a
// different subject, condition, second edit or permission is not a correction.
const modal = /必须|务必|可以|允许|禁止|不得|不允许|不可以/g;
const forbidden = /^(禁止|不得|不允许|不可以)$/;
function oppositeModal(a, b) {
  for (const m of a.matchAll(modal)) {
    const prefix = a.slice(0, m.index);
    const suffix = a.slice(m.index + m[0].length);
    if (!suffix || /[不未非]$/.test(prefix) || !b.startsWith(prefix) || !b.endsWith(suffix)) continue;
    const other = b.slice(prefix.length, b.length - suffix.length);
    if (/^(?:必须|务必|可以|允许|禁止|不得|不允许|不可以)$/.test(other) && forbidden.test(m[0]) !== forbidden.test(other)) return true;
  }
  return false;
}

// Single named tools/settings, not arbitrary Chinese clauses after “使用”.
// Spaces inside a name (e.g. Microsoft Edge) are significant. No lists, paths,
// subordinate clauses or explanations may be consumed as one replaceable value.
const value = String.raw`[A-Za-z0-9][A-Za-z0-9._+#-]{0,47}(?: [A-Za-z0-9][A-Za-z0-9._+#-]{0,47}){0,2}`;
const tail = String.raw`\s*((?:[\u3400-\u9fff].*)?)`;
const setting = new RegExp(`^(.*?)(使用|采用|改用|用|设置为|设为|为|是)\\s*(${value})${tail}$`);
const change = new RegExp(`^(.*?)从\\s*(${value})\\s*改用\\s*(${value})${tail}$`);
function valueFrame(s) {
  const sw = change.exec(s);
  if (sw) return { scope: sw[1], verb: 'use', from: sw[2], to: sw[3], tail: sw[4] };
  const m = setting.exec(s);
  if (!m) return null;
  const verb = /^(使用|采用|改用|用)$/.test(m[2]) ? 'use' : m[2];
  return { scope: m[1], verb, to: m[3], tail: m[4] };
}

// A procedural-help proposition needs *both* step-by-step assistance and
// inexperience. Consume both clauses in full so that no extra facts disappear.
const guide = String.raw`(?:需要|希望)(?:别人|他人|有人)(?:一步步|逐步|一步一步)(?:告知|指导|讲解)`;
const topic = String.raw`([A-Za-z][A-Za-z0-9._+-]{0,47})`;
const operation = '(发布|部署|上传|安装)';
const commands = '(?:相关)?(?:的)?(?:命令行流程|命令行操作|命令|操作流程)';
const noviceFirst = new RegExp(`^(?:用户|我)不熟悉\\s*${topic}\\s*${operation}${commands}[，,]\\s*${guide}(?:操作)?步骤$`);
const helpFirst = new RegExp(`^(?:用户|我)${guide}如何(?:将|把)包${operation}到\\s*${topic}[，,]\\s*因为(?:自己|用户|我)不熟悉${commands}$`);
function guidedTask(s) {
  const n = noviceFirst.exec(s);
  if (n) return `${n[1]}:${n[2]}`;
  const h = helpFirst.exec(s);
  return h ? `${h[2]}:${h[1]}` : null;
}

// Outside the two-clause frame, only normalize step-help wording. Everything
// outside the matched phrase remains literal, including the full task and scope.
function stepHelp(s) {
  const step = /(?:一步一步|一步步|逐步)(?=指导|讲解|告知)/g;
  if (!step.test(s)) return null;
  return s.replace(step, '逐步')
    .replace(/^(?:用户|我)(?:希望|需要)(?=(?:有人|别人|他人)?逐步)/, '用户需要');
}

const guards = [
  /指导|告知|讲解|引导/, /批准|同意|授权|确认/, /代为|代替|代办/,
  /不得|不|未|禁止|无需/, /仅|只在|除非|如果|限于/,
];

/** Compare two memory texts, symmetrically and without external state. */
export function memoryRelation(a, b, subjectA = '', subjectB = '') {
  if (subjectA && subjectB && subjectA !== subjectB) return 'distinct';
  a = clean(a); b = clean(b);
  if (!a || !b) return 'unknown';
  if (a === b) return 'equivalent';
  if (oppositeModal(a, b)) return 'correction';

  const x = valueFrame(a), y = valueFrame(b);
  if (x && y) {
    if (x.scope !== y.scope || x.verb !== y.verb || x.tail !== y.tail) return 'distinct';
    // Permissions, alternatives and negative assertions can coexist.
    if (/[不未禁或仅只]|如果|除非|可以|允许/.test(x.scope) || /^(?:和|与|以及|或)/.test(x.tail) ||
        [x.to, y.to, x.from, y.from].some(v => /\b(?:and|or)\b/i.test(v ?? ''))) return 'distinct';
    // “是/为” alone need not denote an exclusive slot (e.g. 喜欢的游戏是…).
    if (/^(是|为)$/.test(x.verb) && !/(?:端口|版本|时区|语言|浏览器|编辑器|默认值)$/.test(x.scope)) return 'distinct';
    if (x.from || y.from) {
      const [sw, old] = x.from ? [x, y] : [y, x];
      return !old.from && old.to === sw.from && sw.to !== sw.from ? 'correction' : 'distinct';
    }
    if (x.to !== y.to) return 'correction';
    return 'equivalent';
  }

  const helpA = stepHelp(a);
  if (helpA && helpA === stepHelp(b)) return 'equivalent';
  const taskA = guidedTask(a), taskB = guidedTask(b);
  if (taskA || taskB) return taskA === taskB ? 'equivalent' : 'distinct';
  // A longer statement that literally contains the whole shorter one may add a
  // value or permission. Do not let fuzzy matching erase the added information.
  if (a.includes(b) || b.includes(a)) return 'distinct';
  if (guards.some(re => re.test(a) !== re.test(b))) return 'distinct';
  // Different literal identifiers/numbers are evidence against a fuzzy merge,
  // even when their surrounding prose isn't one of the supported frames.
  const literals = /[A-Za-z0-9][A-Za-z0-9._+#-]*/g;
  if (JSON.stringify(a.match(literals)) !== JSON.stringify(b.match(literals))) return 'distinct';
  const scope = /在([^，。；,;]{1,24}?)(?:环境中|范围内|期间)/;
  if (a.match(scope)?.[0] !== b.match(scope)?.[0]) return 'distinct';
  return 'unknown';
}
