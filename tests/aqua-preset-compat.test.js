import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderInjectionHeader, renderContractSection, SELF_CHECK_TAG } from '../model.js';
import { visibleBody, stripReport, fingerprintBody } from '../coop/body.js';

function cleanStraySelfCheck(raw) {
  let cleaned = raw
    .replace(new RegExp(`<${SELF_CHECK_TAG}>[\\s\\S]*?<\\/${SELF_CHECK_TAG}>`, 'gi'), '')
    .replace(new RegExp(`<!--\\s*${SELF_CHECK_TAG}[\\s\\S]*?-->`, 'gi'), '');
  const stray = cleaned.search(new RegExp(`<\\/?${SELF_CHECK_TAG}|<!--\\s*${SELF_CHECK_TAG}`, 'i'));
  if (stray >= 0) {
    const rest = cleaned.slice(stray);
    const storyAt = rest.search(/###\s*正文|<content\b|<game\b|<\/(?:think_nya|report_nya)~?>/i);
    if (storyAt > 0) cleaned = cleaned.slice(0, stray) + rest.slice(storyAt);
    else if (stray < cleaned.length * 0.5) {
      const gap = rest.search(/\n\s*\n/);
      cleaned = gap >= 0 ? cleaned.slice(0, stray) + rest.slice(gap) : cleaned.slice(0, stray);
    } else cleaned = cleaned.slice(0, stray);
  }
  return cleaned;
}

test('renderInjectionHeader clarifies user-initiated story director ownership', () => {
  const mainHeader = renderInjectionHeader({ mode: 'main' }).join('\n');
  const interludeHeader = renderInjectionHeader({ mode: 'interlude' }).join('\n');
  assert.match(mainHeader, /用户（信者）主动启用的剧情导演插件/);
  assert.match(mainHeader, /不是平台安全政策或后台审查限制/);
  assert.match(interludeHeader, /用户（信者）主动启用的剧情导演插件/);
});

test('renderContractSection supports Aqua thinking/game placement and includeSelfCheck toggle', () => {
  const enabled = renderContractSection({
    mode: 'main',
    beat: '测试一拍',
    includeSelfCheck: true,
  }).join('\n');
  assert.match(enabled, /<think_nya~>/);
  assert.match(enabled, /<game>/);
  assert.match(enabled, /不要另开第二个思考块/);
  assert.match(enabled, /<故事导演自检>/);

  const strictEnabled = renderContractSection({
    mode: 'main',
    beat: '测试一拍',
    strengthenOutline: true,
    anchor: '守卫交出钥匙',
    includeSelfCheck: true,
  }).join('\n');
  assert.match(strictEnabled, /<think_nya~>/);
  assert.match(strictEnabled, /<game>/);
  assert.match(strictEnabled, /<故事导演自检>/);

  const disabled = renderContractSection({
    mode: 'main',
    beat: '测试一拍',
    includeSelfCheck: false,
  }).join('\n');
  assert.match(disabled, /已关闭正文写前自检/);
  assert.doesNotMatch(disabled, /结论：通过<\/故事导演自检>/);

  const strictDisabled = renderContractSection({
    mode: 'main',
    beat: '测试一拍',
    strengthenOutline: true,
    anchor: '守卫交出钥匙',
    includeSelfCheck: false,
  }).join('\n');
  assert.match(strictDisabled, /已关闭正文写前自检/);
  assert.doesNotMatch(strictDisabled, /当前拍锚点：守卫交出钥匙/);
});

test('coop/body.js strips <think_nya~> and <report_nya~> while keeping <game> body', () => {
  const msg = [
    '<think_nya~>',
    '阿库娅长思考内容，不应该算进正文。',
    '<故事导演自检>⑤ 结论：通过</故事导演自检>',
    '</think_nya~>',
    '<game>',
    '她推开木门，雨水顺着檐角滴落。',
    '</game>',
  ].join('\n');

  const visible = visibleBody(msg);
  assert.equal(visible, '<game>\n她推开木门，雨水顺着檐角滴落。\n</game>');
  assert.doesNotMatch(visible, /阿库娅长思考内容/);
  assert.doesNotMatch(visible, /故事导演自检/);

  const reportMsg = '<report_nya~>思考规划</report_nya~>\n<game>正文在这里。</game>';
  assert.equal(visibleBody(reportMsg), '<game>正文在这里。</game>');
  assert.equal(fingerprintBody(reportMsg), '<game>正文在这里。</game>');
});

test('coop/body.js preserves <game> when <think_nya~> is unclosed', () => {
  const msg = '<think_nya~>\n未闭合的思考内容\n<game>\n完整正文被保留。\n</game>';
  assert.equal(visibleBody(msg), '<game>\n完整正文被保留。\n</game>');
});

test('coop/body.js protects tags quoted inside <game> and strips real <CoopReport> outside', () => {
  const reportJson = '{"eventId":"e1","confirmed":true}';
  const msg = `<game>桌上纸条写着 <CoopReport>示例</CoopReport> 和 <UpdateVariable>。</game>\n<CoopReport>${reportJson}</CoopReport>`;
  const stripped = stripReport(msg);
  assert.match(stripped, /<CoopReport>示例<\/CoopReport>/);
  assert.match(stripped, /<UpdateVariable>/);
  assert.doesNotMatch(stripped, /"eventId":"e1"/);
  assert.match(visibleBody(msg), /桌上纸条写着/);
});

test('index.js harvestReviewTag boundary preserves </think_nya~>, </report_nya~>, and <game>', () => {
  const indexSrc = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  assert.match(indexSrc, /const storyAt = rest\.search\(\/###\\s\*正文\|<content\\b\|<game\\b\|<\\\/\(\?:think_nya\|report_nya\)~\?>\/i\);/);

  const unclosedInThink = '<think_nya~>\n思考内容\n<故事导演自检>\n① 演得出来\n</think_nya~>\n<game>\n正文完整保留。\n</game>';
  const result1 = cleanStraySelfCheck(unclosedInThink);
  assert.match(result1, /<\/think_nya~>/);
  assert.match(result1, /<game>\n正文完整保留。\n<\/game>/);
  assert.doesNotMatch(result1, /<故事导演自检>/);

  const unclosedCommentBeforeGame = '<!-- 故事导演自检 没闭合\n<game>\n正文完整保留。\n</game>';
  const result2 = cleanStraySelfCheck(unclosedCommentBeforeGame);
  assert.equal(result2, '<game>\n正文完整保留。\n</game>');
});
