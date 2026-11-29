import assert from 'node:assert/strict';
import test from 'node:test';
import { memoryRelation } from '../lib/memory-relation.mjs';

const novice = '用户不熟悉 npm 发布命令，需要别人一步步告知操作步骤';
const guidance = '用户希望有人逐步指导如何将包发布到 npm，因为自己不熟悉命令行流程';
const policy = '用户说明，每次发布正式版本时，助手必须先向维护者展示完整的操作步骤和变更记录，然后等待书面确认';

const cases = [
  ['equivalent', 'same proposition with reversed explanation', novice, guidance],
  ['equivalent', 'topic is a slot, not a special registry name', novice.replace('npm', 'PyPI'), guidance.replace('npm', 'PyPI')],
  ['equivalent', 'insignificant boundary whitespace and full stop', '用户使用 Edge。', ' 用户使用 Edge '],
  ['correction', 'one opposing modality in a long shared frame', policy, policy.replace('必须', '禁止')],
  ['correction', 'same usage frame changes tool', '用户在手机上使用 Microsoft Edge', '用户在手机上使用 Firefox'],
  ['correction', 'old value matches an explicit switch', '用户在手机上使用 Firefox', '用户在手机上从 Firefox 改用 Brave'],
  ['correction', 'same setting changes numeric value', '用户的默认端口为 8080', '用户的默认端口为 8000'],
  ['distinct', 'procedure help and approval are independent', '每次使用命令行发布新版本到远程仓库时，用户需要逐步指导', '每次使用命令行发布新版本到远程仓库时，用户需要本人同意'],
  ['distinct', 'extra permission is not equivalent to the shorter proposition', novice, `${novice}，也愿意让助手代为发布`],
  ['distinct', 'paraphrase plus an independent condition', novice, `${guidance}，但必须亲自确认`],
  ['distinct', 'same frame but different scope', '用户在手机上使用 Edge', '用户在电脑上使用 Edge'],
  ['distinct', 'negative factual assertion is not a replacement order', '用户在手机上使用 Edge', '用户在手机上不使用 Edge'],
  ['distinct', 'unfamiliarity and guidance refer to different topics', novice, guidance.replace('npm', 'PyPI')],
  ['distinct', 'switch source does not match', '用户在手机上使用 Opera', '用户在手机上从 Firefox 改用 Brave'],
  ['distinct', 'preserve multiple independent values', '用户在手机上使用 Edge', '用户在手机上使用 Edge 和 Firefox'],
  ['equivalent', 'step synonym does not depend on a named tool', '用户不熟悉镜像构建，需要有人一步步指导', '用户不熟悉镜像构建，需要有人逐步指导'],
  ['correction', 'tool switch preserves the trailing task', '用户使用 Docker 构建镜像', '用户从 Docker 改用 Podman 构建镜像'],
  ['distinct', 'a changed trailing task is not a tool correction', '用户使用 Docker 构建镜像', '用户使用 Podman 部署镜像'],
  ['distinct', 'permitted tools are not necessarily mutually exclusive', '助手可以使用 Git', '助手可以使用 SVN'],
  ['distinct', 'an English conjunction is not part of a product name', '用户使用 Edge', '用户使用 Edge and Firefox'],
  ['distinct', 'different scopes on a shared policy', '用户在生产环境中部署服务之前需要先检查变更记录', '用户在测试环境中部署服务之前需要先检查变更记录'],
  ['correction', 'direct replacement phrasing needs no source clause', '用户用 pnpm 发布', '用户改用 yarn 发布'],
  ['equivalent', 'first-person and profile step-help intents', '用户希望逐步指导 npm 发布流程', '我需要一步一步指导 npm 发布流程'],
  ['distinct', 'permission to act is not just procedural help', novice, '用户不熟悉 npm 发布相关命令，需要别人一步步告知或代为执行'],
  ['distinct', 'a generic copula does not turn different interests into corrections', '用户喜欢的游戏是 Hades', '用户喜欢的游戏是 Portal'],
  ['distinct', 'a different list item is not an exclusive setting', '用户使用 Edge 或 Firefox', '用户使用 Brave 或 Firefox'],
  ['distinct', 'compatibility claims can coexist', '该工具适用于 Windows', '该工具适用于 Linux'],
  ['unknown', 'unsupported prose has no claimed relation', '院子里的花开了', '喜欢看电影'],
  ['unknown', 'absence of evidence', '', ''],
];
for (const [expected, label, a, b] of cases) {
  test(label, () => {
    assert.equal(memoryRelation(a, b), expected);
    assert.equal(memoryRelation(b, a), expected);
  });
}
