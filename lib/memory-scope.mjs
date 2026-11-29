// Temporal scope is assessed on the original wording, before an LLM can turn
// “这次我希望…” into a permanent “用户偏好…”. Bare dates aren't a veto on todos.
const oneOff = /这(?:一)?次|此次|本次|这(?:一)?轮|本轮|这(?:一)?回|本回|(?:当前|这个|本)(?:会话|对话|任务|演示|回答|回复)|仅此一次|暂时|临时(?=先|只|用|改|要求|希望)|\b(?:this time|just for now|for (?:this|the current) (?:demo|session|task|reply|turn))\b/i;
const todayRequest = /今天(?:先|暂|只|就|请|我希望|我要求)|\b(?:for today only|just for today)\b/i;
// A trailing “仅限本次演示。” qualifies the preceding request, unlike a new
// preamble “仅限本次演示，…”. Do not orphan that suffix when cutting at commas.
const commaBoundary = /(?<=[，,])(?!\s*(?:仅限|只限|仅适用于|仅此)(?:本|这|此|一)[^，,。！？!?；;\n]{0,12}[。！？!?；;\n]?\s*$)/;
export const recurringRequest = /^(?:每(?:一?次|当)).{0,40}我都(?:希望你|要求你)/;
const reminder = /提醒我|(?:我的)?待办[:：是]|记得做|回头要|后续要|稍后要|等下要|\bremind me\b/i;
const explicitTodo = s => reminder.test(s) && !/(?:不要|不用|不必|别|不想让你|不希望你)(?:再)?提醒/.test(s);
const newScope = /^(?:(?:但(?:是)?|不过|而|另外)[，,\s]*)?(?:请(?:你)?记住|记住|以后|今后|往后|从今|从现在开始|平时|通常|一直|长期|我(?:一直|平时|通常|一向)|提醒我|我的待办)/;
const preface = /^(?:(?:但(?:是)?|不过|另外)\s*)?(?:请(?:你)?|要)?(?:记住|记一下|记下来|别忘了)[，,：:]$/;

// Commas still separate independent rule candidates. Keep an explicit memory
// preface attached to its object, and carry a scoped introduction across commas
// until a new durable clause or sentence starts.
function* scopedClauses(text, allowReminder = true) {
  for (const sentence of String(text || '').split(/(?<=[。！？!?；;\n])/)) {
    let temporary = false;
    let scopedRequest = false;
    let prefix = '';
    for (const part of sentence.split(commaBoundary)) {
      let clause = prefix + part;
      const s = clause.trim();
      prefix = '';
      if (!s) continue;
      if (preface.test(s)) { prefix = clause; continue; }
      // A complete scoped request can precede an unrelated personal statement;
      // a bare preamble (“这次演示，…”) still governs the request after it.
      const personal = scopedRequest && s.replace(/^(?:但是|但|不过|另外)\s*/, '');
      const independent = personal && /^(?:我的|我是|我(?:不)?(?:喜欢|熟悉|懂|会)|我偏好|我习惯)/.test(personal);
      if (independent) clause = personal;
      if (newScope.test(s) || explicitTodo(s) || independent) {
        temporary = false;
        scopedRequest = false;
      }
      const request = s.replace(recurringRequest, ''); // “这次升级” can be the topic of a recurring request.
      if (oneOff.test(request) || todayRequest.test(request)) temporary = !(allowReminder && explicitTodo(s));
      if (temporary && /希望|要求|输出|回答|回复|请|只用/.test(s)) scopedRequest = true;
      yield { clause, temporary };
    }
  }
}

export const durableClauses = text => Array.from(scopedClauses(text)).filter(c => !c.temporary).map(c => c.clause);
// Model output / legacy candidates may only claim the reminder exception as todos.
export const isTemporaryMemory = (text, kind) => Array.from(scopedClauses(text, kind === 'todo')).some(c => c.temporary);
