import test from 'node:test';
import assert from 'node:assert/strict';
import {
  autonomousReviewPolicy,
  BANNED_AI_SLOP_EN_PATTERN,
  BANNED_AI_SLOP_ZH_PATTERN,
  BANNED_ZH_PROSE_PUNCTUATION_PATTERN,
  compactReviewCandidates,
  EDITORIAL_TAKE_LIMITS,
  normalizeAutonomousOutbox as normalize,
  normalizeTakeText,
  releaseReviewContext,
  rememberCandidateReviews as remember,
  reviewFingerprint as fp,
  selectReviewCandidates as select,
  skipUnchangedBlocked as skip,
  validateReleaseEditorialTake,
} from './ai-autonomy.mjs';
import { providerPromptCommand } from './ai-session-send.mjs';

const candidates = [{ id: 'a', rawTitle: 'New SDK', rawBody: 'v2 released', sourceUrl: 'https://example.org/release' }, { id: 'b', rawTitle: 'Company appointment' }];
const ready = { intent: 'release_publish', ready: true, riskLevel: 'low', decisions: [{ candidateId: 'a', action: 'approve', confidence: .9, release: { title: 'SDK v2' } }, { candidateId: 'b', action: 'reject', reason: 'not a release' }] };

test('verified approval and terminal rejection preserved', () => assert.deepEqual(normalize(ready, candidates), ready));
test('human deferral becomes terminal rejection without publishing', () => { const x=structuredClone(ready);x.decisions[0].action='needs_review';assert.equal(normalize(x,candidates).decisions[0].action,'reject');assert.equal(x.decisions[0].action,'needs_review'); });
test('low-confidence approvals never enter human pending queue', () => {for(const v of [.84,undefined,NaN,Infinity]) { const x=structuredClone(ready);x.decisions[0].confidence=v;assert.equal(normalize(x,candidates).decisions[0].action,'reject'); }});
test('threshold approval preserved', () => {const x=structuredClone(ready);x.decisions[0].confidence=.85;assert.equal(normalize(x,candidates).decisions[0].action,'approve');});
test('infrastructure blocked ready=false never forced ready', () => {const x={intent:'release_publish',ready:false};assert.equal(normalize(x,candidates),x);});
test('deployment intent never normalized', () => {const x={intent:'code_deploy',ready:true};assert.equal(normalize(x,candidates),x);});
test('missing decisions rejected', () => assert.throws(()=>normalize({...ready,decisions:[]},candidates),/incomplete/));
test('duplicate decisions rejected', () => assert.throws(()=>normalize({...ready,decisions:[ready.decisions[0],ready.decisions[0]]},candidates),/duplicate/));
test('unknown candidate rejected', () => assert.throws(()=>normalize({...ready,decisions:[{candidateId:'z',action:'approve'}]},candidates),/unknown/));
test('invalid action rejected', () => assert.throws(()=>normalize({...ready,decisions:[{candidateId:'a',action:'ignore'}]},candidates),/invalid_action/));
test('fingerprint stable across ordering and old human review timestamps', () => assert.equal(fp(candidates),fp([...candidates].reverse().map(c=>({...c,metadata:{aiReview:{action:'needs_review',reviewedAt:Date.now()}}})))));
test('new evidence changes fingerprint', () => assert.notEqual(fp(candidates),fp(candidates.map(c=>({...c,rawBody:'new evidence'})))));
test('unchanged blocked and failed batches cooled down, changed candidates eligible', () => {for(const status of ['blocked','failed'])assert.equal(skip({fingerprint:fp(candidates),status,at:1000},fp(candidates),2000),true);assert.equal(skip({fingerprint:fp(candidates),status:'blocked',at:1000},'new',2000),false);});
test('success, expired cooldown and future timestamps cannot suppress review', () => {assert.equal(skip({fingerprint:'x',status:'published',at:1000},'x',2000),false);assert.equal(skip({fingerprint:'x',status:'blocked',at:1000},'x',1001+86400000),false);assert.equal(skip({fingerprint:'x',status:'blocked',at:3000},'x',2000),false);});
test('autonomous policy retains confidence, environment and effect boundaries', () => {for(const t of ['0.85','environment','Do not publish','Do not ask a human'])assert.ok(autonomousReviewPolicy.includes(t));});

test('review inputs drop obsolete human instructions and bound source bodies', () => { const original = [{ id:'a', rawBody:'x'.repeat(10000), metadata:{aiReview:{reason:'ask human'}} }];const compact=compactReviewCandidates(original);assert.equal(compact[0].rawBody.length,1600);assert.equal(compact[0].metadata,undefined);assert.equal(original[0].rawBody.length,10000); });
test('review CLI exposes only evidence reading and outbox writing', () => {const old=process.env.AI_HARNESS_INTENT;try{process.env.AI_HARNESS_INTENT='release_publish';const command=providerPromptCommand('claude','review','/fixture');assert.ok(command.includes('--tools Read,Write'));assert.ok(command.includes('--disable-slash-commands'));assert.ok(!command.includes('Bash'));process.env.AI_HARNESS_INTENT='code_deploy';assert.ok(!providerPromptCommand('claude','test','/fixture').includes('--tools Read,Write'));}finally{if(old===undefined)delete process.env.AI_HARNESS_INTENT;else process.env.AI_HARNESS_INTENT=old;}});

test('candidate cooldown survives changed batches and allows new work', () => {
  const cache=remember({},[candidates[0]],'failed','run1',1000);
  assert.deepEqual(select([candidates[1],candidates[0]],cache,8,2000),[candidates[1]]);
  assert.equal(select(candidates,cache,8,1000+86400000).length,2);
});
test('new evidence bypasses candidate cooldown immediately', () => {
  const cache=remember({},[candidates[0]],'blocked','run1',1000);
  const changed={...candidates[0],rawBody:'new verified evidence'};
  assert.deepEqual(select([changed],cache,8,2000),[changed]);
});
test('successful unchanged candidate suppressed and next pending item selected', () => {
  const cache=remember({},[candidates[0]],'published','run1',1000);
  assert.deepEqual(select(candidates,cache,1,2000),[candidates[1]]);
  assert.equal(select(candidates,cache,8,1000+7*86400000).length,2);
});
test('checkpoint expires, prunes history and never mutates input', () => {
  const old=remember({},[candidates[0]],'failed','run1',1000);
  const fresh=remember(old,[candidates[1]],'published','run2',1000+8*86400000);
  assert.equal(fresh.candidates.a,undefined);
  assert.equal(old.candidates.b,undefined);
  assert.deepEqual(select(candidates,{candidates:{a:{fingerprint:fp([candidates[0]]),status:'failed',at:3000}}},8,2000),candidates);
});
test('self-contained editorial context contains real schema and no deployment checklist', () => {
  const text=releaseReviewContext({runId:'fixture',provider:'claude',outboxPath:'/fixture/outbox.json',candidates,localHealth:{ok:true,status:200},remoteHealth:{ok:true,status:200}});
  for(const token of ['candidateId','confidence','whatChanged','sourceUrl','end_user','checksExpected','ai_review_apply','Do not read repository files'])assert.ok(text.includes(token),token);
  assert.ok(!text.includes('"checksExpected": ["build"'));
  assert.ok(!text.includes('researcher'));
});

test('review token budgets reach the CLI inside a persistent tmux server', () => {
  const old = process.env.AI_HARNESS_INTENT;
  try {
    process.env.AI_HARNESS_INTENT = 'release_publish';
    const command = providerPromptCommand('claude', 'review', '/fixture');
    assert.match(command, /exec env CLAUDE_CODE_MAX_OUTPUT_TOKENS='32768' MAX_THINKING_TOKENS='2048' claude/);
  } finally {
    if (old === undefined) delete process.env.AI_HARNESS_INTENT;
    else process.env.AI_HARNESS_INTENT = old;
  }
});

const VALID_TAKE_EN = [
  'Exposing structured tool retries directly in the official SDK removes brittle wrapper code teams write around transient 429 and timeout errors. The catch lives in default retry budgets because exponential backoff still burns per-minute token quotas, so production callers must pair automatic retries with idempotency keys and strict per-request timeout bounds.',
  'Across competing model APIs, baking reliability primitives into first-party clients genuinely cuts maintenance overhead for lean teams while pulling callers deeper into one vendor stack. Standalone LLM proxy tools lose an easy wedge when official SDKs handle jittered backoff cleanly, though multi-provider architectures still require an external gateway whenever traffic must fail over across different labs.',
  'Our read is that over the next six to twelve months official SDKs across major labs will standardize built-in circuit breakers, budget ceilings, and deterministic replay logs. The concrete signal to watch is whether competing APIs begin returning server-side retry-budget headers so clients can shed excess load ahead of hard throttling.',
].join('\n\n');

const VALID_TAKE_ZH = [
  '官方把结构化工具重试直接放进主 SDK，等于替研发团队去掉一层专门处理 429 限流和超时的外围封装。真正要防的坑在默认退避策略里，自动重试仍然会消耗每分钟令牌额度，高并发服务上线前必须配齐幂等键与单请求超时上限，避免重试风暴放大上游抖动。',
  '横向对比主流模型接口，厂商把可靠性原语收进官方客户端确实能帮中小团队节省维护人力，同时也在悄悄抬高迁移成本。原本靠重试与限流封装站稳脚跟的第三方代理层差异化正在变薄，但只要业务还需要跨多家模型家族容灾，独立路由网关就很难被彻底取代。',
  '我们的判断是，未来半年到一年内，熔断保护、费用上限和可重放请求日志会陆续成为头部官方 SDK 的默认配置。接下来最值得盯紧的观察信号，是各家接口是否开始下发服务端重试预算响应头，让客户端在触发硬限流前就能主动降级。',
].join('\n\n');

test('normalizeTakeText preserves \\n\\n paragraph breaks while normalizing horizontal whitespace per paragraph', () => {
  const messy = '  Para   one\twith  spaces.\r\nsoft wrap line.\r\n\r\n   Para\ttwo   here. \n  \n\n  Para   three.  ';
  assert.equal(normalizeTakeText(messy), 'Para one with spaces. soft wrap line.\n\nPara two here.\n\nPara three.');
  assert.equal(normalizeTakeText('   \n\n\t  '), null);
  assert.equal(normalizeTakeText(null), null);
});

test('review policy and self-contained context enforce 3-layer ReleaseLog x khazix-skills commentary for importance >= 2', () => {
  assert.deepEqual(EDITORIAL_TAKE_LIMITS, {
    minEnWords: 110,
    maxEnWords: 260,
    minZhChars: 200,
    maxZhChars: 480,
    minZhHanChars: 120,
    requiredParagraphs: 3,
  });

  for (const token of [
    'ReleaseLog Take',
    'editorialTake',
    'editorialTakeZh',
    'importance >= 2',
    '140-210 words',
    '110-260 words',
    '250-400',
    '200-480',
    '3 paragraphs',
    'What it actually is',
    'Industry impact',
    'Future trend',
  ]) {
    assert.ok(autonomousReviewPolicy.includes(token), `policy missing ${token}`);
  }

  const text = releaseReviewContext({
    runId: 'fixture-take',
    provider: 'claude',
    outboxPath: '/fixture/outbox.json',
    candidates,
    localHealth: { ok: true, status: 200 },
    remoteHealth: { ok: true, status: 200 },
  });
  for (const token of ['editorialTake', 'editorialTakeZh', 'importance >= 2', 'importance === 1', '140-210 words', '250-400']) {
    assert.ok(text.includes(token), `context missing ${token}`);
  }

  // Verify the 3-paragraph example shape embedded in releaseReviewContext itself passes validation
  const exampleMatch = text.match(/Example shape:\n(\{[\s\S]*?\})\n\n## Recently published records/);
  assert.ok(exampleMatch, 'expected JSON example shape in context');
  const exampleObj = JSON.parse(exampleMatch[1]);
  const exampleCheck = validateReleaseEditorialTake(exampleObj.decisions[0].release);
  assert.equal(exampleCheck.ok, true, JSON.stringify(exampleCheck));
  assert.equal(exampleCheck.required, true);
  assert.equal(exampleCheck.stats.enParagraphs, 3);
  assert.equal(exampleCheck.stats.zhParagraphs, 3);
});

test('validateReleaseEditorialTake enforces 3-layer bounds, paragraph count, anti-AI-slop, ZH punctuation, inline markup, groundedness, and non-repetition', () => {
  const baseRelease = {
    title: 'SDK v2 introduces native tool retries',
    description: 'Official SDK v2 release adds configurable exponential backoff for tool invocation failures.',
    importance: 2,
    editorialTake: VALID_TAKE_EN,
    editorialTakeZh: VALID_TAKE_ZH,
  };
  const ok = validateReleaseEditorialTake(baseRelease, candidates[0]);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.required, true);
  assert.equal(ok.stats.enParagraphs, 3);
  assert.equal(ok.stats.zhParagraphs, 3);
  assert.ok(ok.stats.enWords >= EDITORIAL_TAKE_LIMITS.minEnWords && ok.stats.enWords <= EDITORIAL_TAKE_LIMITS.maxEnWords);
  assert.ok(ok.stats.zhChars >= EDITORIAL_TAKE_LIMITS.minZhChars && ok.stats.zhChars <= EDITORIAL_TAKE_LIMITS.maxZhChars);
  assert.ok(ok.stats.zhHanChars >= EDITORIAL_TAKE_LIMITS.minZhHanChars);

  // Importance 1 may omit commentary cleanly
  const imp1 = validateReleaseEditorialTake({ title: 'Minor patch', importance: 1 });
  assert.equal(imp1.ok, true);
  assert.equal(imp1.required, false);

  // Importance >= 2 missing takes fails validation
  const missing = validateReleaseEditorialTake({ title: 'Major model', importance: 3 });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.issues, ['missing_editorial_take', 'missing_editorial_take_zh']);

  // Single-paragraph take within word/char bounds still fails paragraph count for importance >= 2
  const flattened = validateReleaseEditorialTake({
    ...baseRelease,
    editorialTake: VALID_TAKE_EN.replace(/\n\n/g, ' '),
    editorialTakeZh: VALID_TAKE_ZH.replace(/\n\n/g, ''),
  });
  assert.equal(flattened.enOk, false);
  assert.equal(flattened.zhOk, false);
  assert.ok(flattened.enIssues.includes('editorial_take_paragraph_count'));
  assert.ok(flattened.zhIssues.includes('editorial_take_zh_paragraph_count'));

  // Too short / too long EN
  const shortEn = validateReleaseEditorialTake({ ...baseRelease, editorialTake: 'Too short.\n\nStill short.\n\nWay too short.' });
  assert.equal(shortEn.enOk, false);
  assert.ok(shortEn.enIssues.includes('editorial_take_too_short'));
  const longEn = validateReleaseEditorialTake({ ...baseRelease, editorialTake: `${VALID_TAKE_EN} ${VALID_TAKE_EN}` });
  assert.equal(longEn.enOk, false);
  assert.ok(longEn.enIssues.includes('editorial_take_too_long'));

  // Too short / too long / non-Chinese ZH
  const shortZh = validateReleaseEditorialTake({ ...baseRelease, editorialTakeZh: '简短段落一。\n\n简短段落二。\n\n简短段落三。' });
  assert.equal(shortZh.zhOk, false);
  assert.ok(shortZh.zhIssues.includes('editorial_take_zh_too_short'));
  const longZh = validateReleaseEditorialTake({ ...baseRelease, editorialTakeZh: `${VALID_TAKE_ZH}${VALID_TAKE_ZH}` });
  assert.equal(longZh.zhOk, false);
  assert.ok(longZh.zhIssues.includes('editorial_take_zh_too_long'));
  const nonZh = validateReleaseEditorialTake({ ...baseRelease, editorialTakeZh: VALID_TAKE_EN });
  assert.equal(nonZh.zhOk, false);
  assert.ok(nonZh.zhIssues.includes('editorial_take_zh_insufficient_chinese'));

  // Inline 【】 or ** headers rejected
  const inlineMarkup = validateReleaseEditorialTake({
    ...baseRelease,
    editorialTake: `**What it is** ${VALID_TAKE_EN}`,
    editorialTakeZh: `【这是什么】${VALID_TAKE_ZH}`,
  });
  assert.equal(inlineMarkup.enOk, false);
  assert.equal(inlineMarkup.zhOk, false);
  assert.ok(inlineMarkup.enIssues.includes('editorial_take_inline_markup'));
  assert.ok(inlineMarkup.zhIssues.includes('editorial_take_zh_inline_markup'));

  // Verbatim description copy rejected
  const verbatimDesc = VALID_TAKE_EN;
  const verbatim = validateReleaseEditorialTake({
    ...baseRelease,
    description: verbatimDesc,
    editorialTake: verbatimDesc,
  });
  assert.equal(verbatim.enOk, false);
  assert.ok(verbatim.enIssues.includes('editorial_take_verbatim_repetition'));

  // Banned ungrounded claims rejected
  const banned = validateReleaseEditorialTake({
    ...baseRelease,
    editorialTake: VALID_TAKE_EN.replace('The catch lives', 'In our testing we measured lower p99 latency and the catch lives'),
    editorialTakeZh: VALID_TAKE_ZH.replace('真正要防的坑', '根据我们实测的结果，真正要防的坑'),
  });
  assert.equal(banned.enOk, false);
  assert.equal(banned.zhOk, false);
  assert.ok(banned.enIssues.includes('editorial_take_banned_claim'));
  assert.ok(banned.zhIssues.includes('editorial_take_zh_banned_claim'));

  // Anti-AI-slop EN & ZH patterns rejected
  const slop = validateReleaseEditorialTake({
    ...baseRelease,
    editorialTake: VALID_TAKE_EN.replace('The catch lives', 'It is worth noting that this game-changer means the catch lives'),
    editorialTakeZh: VALID_TAKE_ZH.replace('真正要防的坑', '说白了，这意味着真正要防的坑'),
  });
  assert.equal(slop.enOk, false);
  assert.equal(slop.zhOk, false);
  assert.ok(slop.enIssues.includes('editorial_take_ai_slop'));
  assert.ok(slop.zhIssues.includes('editorial_take_zh_ai_slop'));

  // ZH decorative —— and prose ： rejected while ASCII : in technical timestamps/versions stays clean
  const decorativeDash = validateReleaseEditorialTake({
    ...baseRelease,
    editorialTakeZh: VALID_TAKE_ZH.replace('同时也在悄悄抬高迁移成本', '同时——也在悄悄抬高迁移成本'),
  });
  assert.equal(decorativeDash.zhOk, false);
  assert.ok(decorativeDash.zhIssues.includes('editorial_take_zh_decorative_punctuation'));

  const proseColon = validateReleaseEditorialTake({
    ...baseRelease,
    editorialTakeZh: VALID_TAKE_ZH.replace('我们的判断是，', '我们的判断是：'),
  });
  assert.equal(proseColon.zhOk, false);
  assert.ok(proseColon.zhIssues.includes('editorial_take_zh_decorative_punctuation'));

  const technicalAsciiColon = validateReleaseEditorialTake({
    ...baseRelease,
    editorialTakeZh: VALID_TAKE_ZH.replace('429 限流', 'HTTP 429 与 04:10 峰值限流'),
  });
  assert.equal(technicalAsciiColon.zhOk, true, JSON.stringify(technicalAsciiColon));
});

test('anti-AI-slop regexes catch every banned cliché without false-positiving on technical prose', () => {
  for (const sample of [
    "In today's rapidly evolving AI ecosystem, SDKs ship fast.",
    'It is worth noting that rate limits still apply.',
    'Needless to say, teams should audit quotas.',
    'Undeniably, this alters inference routing.',
    'In conclusion, migration takes two sprints.',
    'First, latency drops. Second, retries stabilize. Finally, budgets hold.',
    'This tool-calling spec is a true game-changer.',
    'Prompt caching represents a paradigm shift for agents.',
    'Let us delve into the batch routing spec.',
    'The update underscores the importance of evals.',
    'The CLI empowers teams to ship faster.',
  ]) {
    assert.equal(BANNED_AI_SLOP_EN_PATTERN.test(sample), true, `expected EN slop match: ${sample}`);
  }
  assert.equal(
    BANNED_AI_SLOP_EN_PATTERN.test('The first endpoint sustains 120 tokens per second and finally reaches stable status.'),
    false,
  );

  for (const sample of [
    '说白了这就是降价。',
    '这次调整究竟意味着什么？',
    '这意味着代理层会被挤压。',
    '这本质上是一次定价重构。',
    '换句话说，缓存命中率决定成本。',
    '不可否认，这个接口更稳了。',
    '综上所述，研发需要重做压测。',
    '总的来说，本次改动偏底层。',
    '首先看接口变化，其次看配额，最后看迁移。',
    '值得注意的是，默认配额未同步上调。',
    '对比两家文档后不难发现差异。',
    '新工具链全面赋能研发团队。',
    '计费细粒度成为新的运营抓手。',
    '厂商试图打造闭环生态。',
    '让我们来看看具体参数。',
    '在当今大模型高速演进的时代，工具链也在升级。',
    '随着 AI 技术的发展，推理成本下降。',
    '随着多模态技术的快速发展，推理栈迎来重构。',
  ]) {
    assert.equal(BANNED_AI_SLOP_ZH_PATTERN.test(sample), true, `expected ZH slop match: ${sample}`);
  }
  assert.equal(BANNED_AI_SLOP_ZH_PATTERN.test('研发团队首先核对配额上限，再确认最后一批灰度节点状态。'), false);
  assert.equal(BANNED_ZH_PROSE_PUNCTUATION_PATTERN.test('参数 v2:1 与 05:06 UTC 采样窗口。'), false);
  assert.equal(BANNED_ZH_PROSE_PUNCTUATION_PATTERN.test('推理延迟下降——但成本上升。'), true);
  assert.equal(BANNED_ZH_PROSE_PUNCTUATION_PATTERN.test('核心变化：配额改为按分钟结算。'), true);
});

test('normalizeAutonomousOutbox preserves 3-layer \\n\\n takes, lifts top-level takes, strips bad takes safely, and enforces strict mode', () => {
  const messyEn = `  ${VALID_TAKE_EN.replace(/\n\n/g, '  \r\n\r\n  ')}  `;
  const messyZh = ` ${VALID_TAKE_ZH.replace(/\n\n/g, '\n \n\n')} `;
  const withValidTakes = {
    intent: 'release_publish',
    ready: true,
    riskLevel: 'low',
    decisions: [
      {
        candidateId: 'a',
        action: 'approve',
        confidence: 0.94,
        editorialTake: messyEn,
        editorialTakeZh: messyZh,
        release: { title: 'SDK v2', importance: 2 },
      },
      { candidateId: 'b', action: 'reject', reason: 'not a release' },
    ],
  };
  const normalized = normalize(withValidTakes, candidates);
  assert.equal(normalized.decisions[0].release.editorialTake, VALID_TAKE_EN);
  assert.equal(normalized.decisions[0].release.editorialTakeZh, VALID_TAKE_ZH);
  assert.equal(normalized.decisions[0].release.editorialTake.split('\n\n').length, 3);
  assert.equal(normalized.decisions[0].release.editorialTakeZh.split('\n\n').length, 3);
  assert.equal(normalized.decisions[0].editorialTake, undefined);
  assert.equal(normalized.decisions[0].editorialTakeZh, undefined);

  // Default mode strips banned/slop/malformed commentary without discarding a verified approval
  const withBadTakes = {
    intent: 'release_publish',
    ready: true,
    riskLevel: 'low',
    decisions: [
      {
        candidateId: 'a',
        action: 'approve',
        confidence: 0.94,
        release: {
          title: 'SDK v2',
          importance: 2,
          editorialTake: VALID_TAKE_EN.replace('The catch lives', 'Needless to say, this paradigm shift means the catch lives'),
          editorialTakeZh: VALID_TAKE_ZH.replace('真正要防的坑', '值得注意的是，真正要防的坑'),
        },
      },
      { candidateId: 'b', action: 'reject', reason: 'not a release' },
    ],
  };
  const sanitized = normalize(withBadTakes, candidates);
  assert.equal(sanitized.decisions[0].action, 'approve');
  assert.equal(sanitized.decisions[0].release.editorialTake, undefined);
  assert.equal(sanitized.decisions[0].release.editorialTakeZh, undefined);

  // Strict mode throws when importance >= 2 lacks valid bilingual 3-layer commentary
  const missingTakesImp2 = {
    intent: 'release_publish',
    ready: true,
    riskLevel: 'low',
    decisions: [
      { candidateId: 'a', action: 'approve', confidence: 0.94, release: { title: 'SDK v2', importance: 2 } },
      { candidateId: 'b', action: 'reject', reason: 'not a release' },
    ],
  };
  assert.equal(normalize(missingTakesImp2, candidates).decisions[0].action, 'approve');
  assert.throws(
    () => normalize(missingTakesImp2, candidates, { strictEditorialTake: true }),
    /autonomy_invalid_editorial_take:a:missing_editorial_take,missing_editorial_take_zh/,
  );
  assert.equal(normalize(withValidTakes, candidates, { strictEditorialTake: true }).decisions[0].release.editorialTake, VALID_TAKE_EN);
});
