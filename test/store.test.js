'use strict';
/*
 * store.js の結合テスト（Firebase をインメモリでモック。ネット接続不要）
 * 使い方: node test/store.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// ---------------- Firebase compat API のごく一部を模したモック
class MockDB {
  constructor() { this.tree = {}; this.listeners = []; }
  static segs(p) { return String(p).split('/').filter(Boolean); }
  get(p) {
    let n = this.tree;
    for (const s of MockDB.segs(p)) { if (n == null || typeof n !== 'object') return null; n = n[s]; }
    return n === undefined ? null : JSON.parse(JSON.stringify(n));
  }
  setAt(p, val) {
    val = this.resolve(val);
    const segs = MockDB.segs(p);
    if (!segs.length) { this.tree = val == null ? {} : val; }
    else {
      let n = this.tree;
      for (const s of segs.slice(0, -1)) { if (n[s] == null || typeof n[s] !== 'object') n[s] = {}; n = n[s]; }
      if (val == null) delete n[segs[segs.length - 1]]; else n[segs[segs.length - 1]] = val;
    }
    this.notify();
  }
  resolve(v) {
    if (v && typeof v === 'object') {
      if (v['.sv'] === 'timestamp') return Date.now();
      const o = Array.isArray(v) ? [] : {};
      for (const [k, x] of Object.entries(v)) { const r = this.resolve(x); if (r != null) o[k] = r; }
      return o;
    }
    return v;
  }
  notify() { for (const l of this.listeners) l.cb({ val: () => this.get(l.path) }); }
  ref(p) {
    const db = this;
    return {
      set: async v => db.setAt(p, v),
      update: async obj => { for (const [k, v] of Object.entries(obj)) db.setAt(p + '/' + k, v); },
      remove: async () => db.setAt(p, null),
      on: (ev, cb) => {
        if (p === '.info/connected') return cb({ val: () => true });
        db.listeners.push({ path: p, cb }); cb({ val: () => db.get(p) });
      },
    };
  }
}

function makeFirebase(db, uid) {
  return {
    initializeApp() {},
    database: Object.assign(() => ({ ref: p => db.ref(p) }), { ServerValue: { TIMESTAMP: { '.sv': 'timestamp' } } }),
    auth: () => ({ onAuthStateChanged: cb => cb({ uid }), signInAnonymously: async () => {} }),
  };
}

// 別の uid を持つクライアントを1つ作る（store.js を独立したコンテキストで実行）
const storeSrc = fs.readFileSync(path.join(__dirname, '..', 'js', 'store.js'), 'utf8');
const questionsSrc = fs.readFileSync(path.join(__dirname, '..', 'js', 'questions.js'), 'utf8');
function makeClient(db, uid, role) {
  const ctx = { firebase: makeFirebase(db, uid), FIREBASE_CONFIG: { apiKey: 'x', databaseURL: 'https://x' }, ROOM: 'game', console };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(questionsSrc, ctx);
  vm.runInContext(storeSrc, ctx);
  const S = ctx.Store;
  const c = { uid, S, view: null };
  S.init();
  return S.signIn().then(() => { S.subscribe(role, v => { c.view = v; }); return c; });
}

(async () => {
  const db = new MockDB();
  const admin = await makeClient(db, 'admin-uid', 'admin');
  const screen = await makeClient(db, 'screen-uid', 'screen');
  const names = ['あっち', 'ゆうぞう', 'なんしー', 'たろう', 'はなこ', 'けん'];
  const P = [];
  for (let i = 0; i < names.length; i++) P.push(await makeClient(db, 'p' + i, 'player'));
  for (let i = 0; i < names.length; i++) await P[i].S.player.join(names[i]);
  assert.strictEqual(screen.view.public.counts.players, 6);
  assert.strictEqual(P[0].view.me.name, 'あっち');

  // 管理キー
  assert.strictEqual(admin.view.admin.adminKeySet, false);
  await admin.S.admin.setAdminKey('banauta');
  assert.strictEqual(admin.view.admin.adminKeySet, true);
  assert.ok(admin.S.checkKey('banauta') && !admin.S.checkKey('xxx'));
  await assert.rejects(admin.S.admin.setAdminKey('other'));
  const A = (a, b) => admin.S.admin.run(a, b);

  // 受付前は回答不可
  await assert.rejects(P[0].S.player.answer(0, 0), /締め切られ/);

  // ---------- 練習: 春3 夏2 秋1 冬0
  await A('start_practice');
  assert.strictEqual(screen.view.public.phase, 'open');
  const own = [0, 0, 0, 1, 1, 2];
  for (let i = 0; i < 6; i++) await P[i].S.player.answer(own[i], 0);
  assert.strictEqual(screen.view.public.counts.answered, 6);
  await A('close');
  await assert.rejects(P[0].S.player.answer(0, 0));
  await A('reveal');
  const r = screen.view.public.result;
  assert.deepStrictEqual(r.counts, [3, 2, 1, 0]);
  assert.deepStrictEqual(r.majority, [0]);
  assert.deepStrictEqual(r.minority, [2]);
  assert.strictEqual(P[5].view.me.result.minorityPt, 1);
  assert.strictEqual(P[5].view.me.result.majorityPt, 1);
  assert.strictEqual(P[5].view.me.totals.total, 0);   // 練習は加算しない
  console.log('practice OK');

  // ---------- 本番参加（けん は不参加）
  await A('to_main');
  assert.strictEqual(P[0].view.public.qIndex, -1);
  for (let i = 0; i < 5; i++) await P[i].S.player.enter();
  assert.strictEqual(screen.view.public.counts.entered, 5);

  // ---------- 第1問: A3 B1 C1 D0
  await A('next'); assert.strictEqual(screen.view.public.qIndex, 0); assert.strictEqual(screen.view.public.phase, 'idle');
  await A('open');
  const own1 = [0, 0, 0, 1, 2], guess1 = [0, 0, 0, 0, 1];
  for (let i = 0; i < 5; i++) await P[i].S.player.answer(own1[i], guess1[i]);
  await assert.rejects(P[5].S.player.answer(0, 0), /本番に参加/);
  await P[4].S.player.answer(2, 1); // 回答変更
  await A('close'); await A('reveal');
  assert.deepStrictEqual(screen.view.public.result.counts, [3, 1, 1, 0]);
  assert.deepStrictEqual(screen.view.public.result.minority, [1, 2]);
  assert.deepStrictEqual(screen.view.public.result.majority, [0]);
  assert.strictEqual(P[3].view.me.totals.total, 2);
  assert.strictEqual(P[4].view.me.totals.total, 1);
  assert.strictEqual(P[5].view.me.entered, false);
  console.log('Q1 OK');

  // ---------- 第2問: A2 B2 C1（多数派同率）
  await A('next'); await A('open');
  const own2 = [0, 0, 1, 1, 2], guess2 = [0, 1, 2, 0, 3];
  for (let i = 0; i < 5; i++) await P[i].S.player.answer(own2[i], guess2[i]);
  await A('close'); await A('reveal');
  assert.deepStrictEqual(screen.view.public.result.majority, [0, 1]);
  assert.deepStrictEqual(screen.view.public.result.minority, [2]);
  assert.strictEqual(P[1].view.me.result.majorityPt, 1);
  console.log('Q2 OK');

  // ---------- 第3問: 全員同じ → 少数派なし。締切取消も確認
  await A('next'); await A('open');
  // 第3問の途中で QR から新しく参加 → 自動で本番参加になり、この問題から回答できる
  const late = await makeClient(db, 'p6', 'player');
  await late.S.player.join('おくれて');
  assert.strictEqual(late.view.me.entered, true);
  await late.S.player.answer(3, 3);
  for (let i = 0; i < 5; i++) await P[i].S.player.answer(3, 3);
  await A('close'); await A('reveal');
  assert.deepStrictEqual(screen.view.public.result.minority, []);
  await A('reopen');
  assert.strictEqual(screen.view.public.phase, 'open'); assert.strictEqual(screen.view.public.result, null);
  await A('close'); await A('reveal');
  assert.strictEqual(late.view.me.totals.total, 1);   // 第3問の多数派予想だけ（それまでは0点）
  console.log('Q3 OK');

  // ---------- 最終
  await A('final');
  const groups = screen.view.public.ranking;
  console.log('ranking groups:', JSON.stringify(groups));
  assert.ok(groups.length >= 1 && groups[0].rank === 1 && groups.every(g => g.rank <= 3));
  // 個人画面の順位: 3位以内は発表前は伏せる、4位以下はすぐ出る
  const topId = 'p' + names.indexOf(groups[0].players[0].name);
  const topC = P.find(c => c.uid === topId);
  assert.strictEqual(topC.view.me.final.rank, null);
  assert.strictEqual(late.view.me.final.rank > 3, true);
  for (let i = 0; i < 6; i++) await A('final_next');
  assert.strictEqual(topC.view.me.final.rank, 1);
  assert.strictEqual(screen.view.public.finalReveal, groups.length);
  await A('final_back');
  assert.strictEqual(screen.view.public.finalReveal, groups.length - 1);
  assert.strictEqual(admin.view.admin.ranking[0].rank, 1);
  assert.strictEqual(admin.view.admin.players.length, 7);

  // ---------- 問題の抽選: 1ゲーム perGame 問、全リセット後は前の回と重ならない
  const pool = admin.S.questions.pool, per = admin.view.admin.pool.perGame;
  const game1 = admin.view.admin.questions.map(q => q.text);
  assert.strictEqual(game1.length, per);
  assert.strictEqual(new Set(game1).size, per);
  assert.ok(game1.every(t => pool.some(q => q.text === t)));
  assert.strictEqual(screen.view.public.totalQuestions, per);
  // 第3・9・10問は「もしも」、ほかは普通の問題
  const isM = t => !!pool.find(q => q.text === t).moshimo;
  const checkSlots = qs => qs.forEach((t, n) => assert.strictEqual(isM(t), [2, 8, 9].includes(n), `第${n + 1}問の種類`));
  checkSlots(game1);

  // ---------- kick / reset
  await A('kick', { pid: 'p5' });
  assert.strictEqual(admin.view.admin.players.length, 6);
  await A('reset');
  assert.strictEqual(admin.view.admin.players.length, 0);
  assert.strictEqual(admin.view.admin.adminKeySet, true);   // キーは残る
  assert.strictEqual(screen.view.public.stage, 'practice');
  assert.strictEqual(P[0].view.me, null);                   // 参加画面に戻る
  assert.strictEqual(admin.view.admin.questions.length, 0);   // 次のゲームはまだ抽選前
  await A('start_practice');
  const game2 = admin.view.admin.questions.map(q => q.text);
  assert.strictEqual(game2.length, per);
  assert.ok(game2.every(t => !game1.includes(t)), '2回目は1回目と違う問題');
  // 山が尽きるまで回しても、毎回 perGame 問そろう
  for (let g = 0; g < Math.ceil(pool.length / per) + 1; g++) {
    await A('reset'); await A('to_main');
    assert.strictEqual(admin.view.admin.questions.length, per);
    checkSlots(admin.view.admin.questions.map(q => q.text));
  }
  // ---------- 問題チェンジ: 同じ種類の、今回まだ出していない問題に変わる。受付中なら回答は消えて受付前に戻る
  for (const qi of [0, 2]) {
    await A('goto', { qIndex: qi });
    const before = admin.view.admin.questions.map(q => q.text);
    await A('open');
    await A('change');
    const after = admin.view.admin.questions.map(q => q.text);
    assert.notStrictEqual(after[qi], before[qi]);
    assert.strictEqual(isM(after[qi]), isM(before[qi]));
    assert.ok(!before.includes(after[qi]));
    assert.strictEqual(new Set(after).size, per);
    assert.strictEqual(screen.view.public.phase, 'idle');
    assert.strictEqual(screen.view.public.question.text, after[qi]);
  }
  await A('open'); await A('close');
  await assert.rejects(() => A('change'));   // 締め切ったあとは変えられない
  console.log('draw OK');
  console.log('ALL TESTS PASSED');
})().catch(e => { console.error('FAILED:', e); process.exit(1); });
