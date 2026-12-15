#!/usr/bin/env node
// 本地流程检查。只读取本地稿件，在当前工作目录的 review-log 下新增台账。
import * as fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const [command = 'help', arg, authorsArg, folder] = process.argv.slice(2);
const stages = ['', '立项', '定义设计', '风险切片', '完整构建', '实测打磨', '终审'];
const roles = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0'));
const home = path.resolve('review-log');
const join = path.join;
const sha = x => createHash('sha256').update(x).digest('hex');
const fingerprint = x => sha(JSON.stringify(x));
const requireThat = (ok, message) => { if (!ok) throw new Error(message); };
const save = (f, data) => fs.writeFileSync(f, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
const read = f => {
  requireThat(fs.existsSync(f), '缺少 ' + f);
  try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error('请检查 JSON 文件 ' + f); }
};
const line = s => typeof s === 'string' && !!s.trim();
const isInside = (parent, file) => {
  const rel = path.relative(parent, file);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
};

function help() {
  console.log(`软件产品工作室｜联审台账   Node.js 18+，无依赖，不调用网络
在项目根目录运行，脚本可以使用绝对路径。示例中的 1 是阶段编号。
1 立项 / 2 定义设计 / 3 风险切片 / 4 完整构建 / 5 实测打磨 / 6 终审

1. node review.mjs open 1 02,04 ./packets/G1-v1
   参数依次为阶段、全部主笔编号（逗号分隔）、已冻结的送审快照目录。不要把台账放在送审快照内。
   送审快照应包含代码、差异、构建产物与运行说明，不含密钥和依赖缓存；审查者在副本中运行，不改原件。
   每次 open 都创建一个新版本。保留历版快照及原件，不可覆盖。重开上游会使旧下游失效。
   只读新版本 round.json，把同一份快照路径、运行命令和 A 令牌发给 01 至 12。
   独立回收后写入 A/01.json 至 A/12.json。每人每轮一个 JSON。
   agent 填实际独立任务或会话标识，同一轮不得复用。主笔交自检。
   A 的格式如下，字段值均须替换为实际信息。
   {"agent":"真实标识","token":"A令牌","verdict":"返工","evidence":"实际运行的命令、输出、界面或代码位置与检查边界","whole":"整体判断和最值得保留之处","action":"缺陷、修改及复验方法，或通过依据"}

2. node review.mjs reveal 1
   收齐首评后生成 first.json。将该文件内全部原评和 C 令牌发给所有人。不要提前共享个人回执。
   在 C/01.json 至 C/12.json 收集跨岗质疑，默认 01 回应 02，依次到 12 回应 01。
   可以另行配对，但每人必须被回应一次。不能回应自己。
   {"agent":"真实标识","token":"C令牌","replyTo":"02","reply":"回应对方的具体论点","test":"如何检验判断或实际对照所得"}

3. 收齐交叉意见。主笔阅读全部意见，在本版台账内写 defense.md，逐项答辩，列明核验结果和未决项。
   node review.mjs seal 1
   将生成的 debate.json（含交叉意见、答辩和 B 令牌）、首评原文和快照一同发给全员复决。
   B/01.json 至 B/12.json 的格式如下。inspected 仅在实际运行、打开或查验过本阶段产物时为 true。
   {"agent":"真实标识","token":"B令牌","inspected":true,"verdict":"通过","reason":"复决依据及争议处理结果","blockers":[]}
   verdict 只能是 通过、返工、推倒。blockers 是未解决的阻断项字符串数组，无则填 []。

4. node review.mjs close 1
   12 份终判全部收齐，检查覆盖、版本、主笔回避和 80% 通过率。阻断项或未查验产物均不放行。
   失败后保留记录，修改稿导出到新快照并重新 open 同一阶段。只把通过的版本交给下游。
   node review.mjs status
   从第一阶段重新核查原件和记录。只在六阶段连续通过后报告全部完成。

回执由真实委派产生。若上下文互通，由项目负责人分别收集私下返回的原文，收齐后统一落盘。
本工具校验台账的一致性，不认证人员身份、评语真伪、产品质量或实际运行情况，也不拦截其他软件。
修改快照或既有评审记录会导致复核失败。修改后的产物应另存新版本，勿以改票替代返修。`);
}

// 分块计算大文件摘要，避免将整段构建产物装入内存。
function packet(root) {
  requireThat(fs.existsSync(root) && fs.statSync(root).isDirectory(), '找不到送审目录 ' + root);
  const real = fs.realpathSync(root);
  const log = fs.existsSync(home) ? fs.realpathSync(home) : path.join(fs.realpathSync('.'), 'review-log');
  requireThat(!isInside(real, log) && !isInside(log, real), '送审目录与 review-log 必须互相独立。');
  const data = [], buf = Buffer.alloc(1024 * 1024);
  function visit(dir) {
    for (const name of fs.readdirSync(dir).sort()) {
      const f = join(dir, name), stat = fs.lstatSync(f);
      requireThat(!stat.isSymbolicLink(), '请将链接替换为实际原件 ' + f);
      if (stat.isDirectory()) { visit(f); continue; }
      requireThat(stat.isFile(), '无法核验 ' + f);
      const fd = fs.openSync(f, 'r'), hash = createHash('sha256');
      try {
        let len;
        while ((len = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, len));
      } finally { fs.closeSync(fd); }
      data.push([path.relative(root, f).split(path.sep).join('/'), stat.size, hash.digest('hex')]);
    }
  }
  visit(root);
  requireThat(data.some(row => row[1] > 0), '送审目录缺少有效原件。');
  return data;
}

function latest(s) {
  if (!fs.existsSync(home)) return 0;
  const re = new RegExp('^G' + s + '-v([0-9]+)$');
  return Math.max(0, ...fs.readdirSync(home).map(k => Number(re.exec(k)?.[1] || 0)));
}
const location = (s, v) => join(home, 'G' + s + '-v' + v);
function checkAuthors(authors) {
  requireThat(Array.isArray(authors) && authors.length && authors.length < roles.length &&
    authors.every(r => roles.includes(r)) && new Set(authors).size === authors.length,
    '主笔应为 01 至 12 的不重复编号，至少留一位非主笔。');
}
function open(s, parent) {
  requireThat(authorsArg && folder, '用法为 open 阶段 主笔编号 送审目录');
  const authors = authorsArg.split(/[,，]/).map(x => x.trim());
  checkAuthors(authors);
  const version = latest(s) + 1, dir = location(s, version), root = path.resolve(folder);
  const files = packet(root);
  const body = { stage: s, version, authors, parent, root: path.relative('.', root) || '.', files };
  const token = fingerprint(body);
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(dir);
  for (const name of ['A', 'C', 'B']) fs.mkdirSync(join(dir, name));
  save(join(dir, 'round.json'), { ...body, token });
  console.log(stages[s] + ' v' + version, dir, '\nA 令牌', token);
}

function responses(dir, phase, token, identities) {
  const files = roles.map(role => join(dir, phase, role + '.json'));
  const missing = roles.filter((_, i) => !fs.existsSync(files[i]));
  requireThat(!missing.length, phase + ' 缺少回执 ' + missing.join('、'));
  const replies = new Set(), ids = new Set();
  const rows = roles.map((role, i) => {
    const r = read(files[i]), label = phase + '/' + role + ' ';
    requireThat(r?.token === token, label + '令牌与本轮材料不符。');
    requireThat(line(r.agent), label + '缺少真实任务标识。');
    const id = r.agent.trim();
    requireThat(!ids.has(id) && (!identities.has(id) || identities.get(id) === role), label + '任务标识重复或跨岗复用。');
    identities.set(id, role);
    ids.add(id);
    if (phase !== 'C') requireThat(['通过', '返工', '推倒'].includes(r.verdict), label + '判定无效。');
    if (phase === 'A') requireThat([r.evidence, r.whole, r.action].every(line), label + '首评缺项。');
    if (phase === 'C') {
      requireThat(roles.includes(r.replyTo) && r.replyTo !== role && [r.reply, r.test].every(line), label + '缺少有效的跨岗回应。');
      replies.add(r.replyTo);
    }
    if (phase === 'B') {
      requireThat(typeof r.inspected === 'boolean' && line(r.reason) && Array.isArray(r.blockers)
        && r.blockers.every(line), label + '终判缺项。');
    }
    return { role, receipt: r };
  });
  if (phase === 'C') requireThat(replies.size === roles.length,
    '以下首评尚无人检验 ' + roles.filter(x => !replies.has(x)).join('、'));
  return rows;
}
function verify(f, expected) {
  requireThat(fingerprint(read(f)) === fingerprint(expected), '已有记录与当前材料不一致，请检查 ' + f);
}
function round(s, parent, step) {
  const v = latest(s);
  requireThat(v > 0, stages[s] + '尚未开始。');
  const dir = location(s, v);
  const { token, ...body } = read(join(dir, 'round.json'));
  requireThat(body.stage === s && body.version === v && token === fingerprint(body), '版本登记已变化。');
  requireThat(body.parent === parent, '上游已变更，须重新送审' + stages[s] + '。');
  checkAuthors(body.authors);
  requireThat(fingerprint(packet(path.resolve(body.root))) === fingerprint(body.files),
    stages[s] + '原件已改变，请另开版本重新送审。');
  const ids = new Map();
  const a = responses(dir, 'A', token, ids);
  const first = { rows: a, token: fingerprint(a) };
  const firstFile = join(dir, 'first.json');
  if (step === 'reveal' && !fs.existsSync(firstFile)) save(firstFile, first);
  verify(firstFile, first);
  if (step === 'reveal') return console.log(firstFile, '\nC 令牌', first.token);

  const c = responses(dir, 'C', first.token, ids);
  const defenseFile = join(dir, 'defense.md');
  requireThat(fs.existsSync(defenseFile), '请主笔提交 ' + defenseFile);
  const defense = fs.readFileSync(defenseFile, 'utf8');
  requireThat(line(defense), '答辩不能为空。');
  const debate = { rows: c, defense, token: fingerprint([c, defense]) };
  const debateFile = join(dir, 'debate.json');
  if (step === 'seal' && !fs.existsSync(debateFile)) save(debateFile, debate);
  verify(debateFile, debate);
  if (step === 'seal') return console.log(debateFile, '\nB 令牌', debate.token);

  const b = responses(dir, 'B', debate.token, ids);
  const votes = b.filter(r => !body.authors.includes(r.role));
  const yes = votes.filter(r => r.receipt.verdict === '通过').length;
  const blocked = b.flatMap(r => r.receipt.blockers.map(issue => r.role + ' ' + issue));
  const unseen = b.filter(r => !r.receipt.inspected).map(r => r.role);
  const pass = yes * 5 >= votes.length * 4 && !blocked.length && !unseen.length;
  const decision = { stage: s, version: v, pass, yes, eligible: votes.length, blocked, unseen, digest: fingerprint(b) };
  const decisionFile = join(dir, 'decision.json');
  if (step === 'close' && !fs.existsSync(decisionFile)) save(decisionFile, decision);
  verify(decisionFile, decision);
  const label = stages[s] + ' v' + v + '，非主笔通过 ' + yes + '/' + votes.length;
  requireThat(pass, label + '，未放行。阻断项 ' + blocked.length + '，未查验 ' + (unseen.join('、') || '无') + '。请查看 ' + decisionFile);
  if (step === 'status' || step === 'close') console.log(label + '，记录校验通过。');
  return fingerprint(decision);
}
try {
  if (['help', '-h', '--help'].includes(command)) help();
  else {
    requireThat(['open', 'reveal', 'seal', 'close', 'status'].includes(command), '未知操作，请运行 help。');
    const s = command === 'status' ? 7 : Number(arg);
    requireThat(command === 'status' || (Number.isInteger(s) && s >= 1 && s <= 6), '阶段编号应为 1 至 6。');
    let parent = null;
    for (let i = 1; i < s; i++) parent = round(i, parent, command === 'status' ? 'status' : 'check');
    if (command === 'status') console.log('六阶段联审记录均已通过。');
    else if (command === 'open') open(s, parent);
    else round(s, parent, command);
  }
} catch (error) { console.error('未完成核验｜' + error.message); process.exitCode = 1; }
