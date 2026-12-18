// node --test tests/server.test.cjs (Windows, Node.js 24). Everything stays on loopback.
const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const root = path.resolve(__dirname, '..');
const exe = path.join(os.tmpdir(), 'SpeakEasy-test-' + randomUUID() + '.exe');
const key = 'mock-only-' + randomUUID();
const fakeEnvironment = { ...process.env, OPENAI_API_KEY: 'unused-' + randomUUID() };
const offer = {
  sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n',
  scene: '在咖啡馆点单', voice: 'gleam', pace: 'natural'
};
let host, address, session, exit, sandbox, harness, logs = '';

before(async () => {
  const options = { cwd: root, windowsHide: true, env: fakeEnvironment };
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', '.\\build.ps1',
    '-TestHost', '-Output', exe], { ...options, timeout: 30000 });
  // Scope even the fake vault and exported files to this single test run.
  // The managed .NET runtime still enforces MAX_PATH in nested temp directories.
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'se-'));
  host = spawn(exe, [], { ...options, env: { ...fakeEnvironment, TEMP: sandbox, TMP: sandbox } });
  exit = once(host, 'close');
  host.stderr.on('data', chunk => { logs += chunk; });
  const lines = readline.createInterface({ input: host.stdout });
  const [url] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(10000) }),
    exit.then(() => { throw new Error('Test host exited before startup'); })
  ]);
  lines.on('line', line => { logs += line; });
  address = new URL(url);
  session = address.hash.slice(1);
  assert.equal(address.hostname, '127.0.0.1');
  assert.match(session, /^[0-9a-f]{64}$/i);
  const dirs = fs.readdirSync(sandbox).filter(name => /^SpeakEasy-Harness-[0-9a-f]{32}$/.test(name));
  assert.equal(dirs.length, 1);
  harness = path.join(sandbox, dirs[0]);
});

after(async () => {
  try {
    if (!host) return;
    host.stdin.end('\n');
    const deadline = setTimeout(() => host.kill(), 3000);
    try { assert.deepEqual(await exit, [0, null]); }
    finally { clearTimeout(deadline); }
    assert.ok(!logs.includes(key) && !logs.includes(fakeEnvironment.OPENAI_API_KEY));
  } finally {
    if (fs.existsSync(exe)) fs.unlinkSync(exe);
    if (sandbox) fs.rmdirSync(sandbox); // The isolated TestHost must clean up all its own data.
  }
});

function request(route, body, headers = {}) {
  const get = body === undefined;
  const data = get ? null : Buffer.isBuffer(body) ? body :
    Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const auth = get ? {} : {
    Origin: address.origin, 'X-Session': session,
    'Content-Type': Buffer.isBuffer(body) ? 'audio/wav' : 'application/json',
    'Content-Length': data.length
  };
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: address.port, path: route, method: get ? 'GET' : 'POST',
      headers: { ...auth, ...headers }, agent: false, signal: AbortSignal.timeout(5000)
    }, response => {
      response.setEncoding('utf8');
      let text = '';
      response.on('data', part => { text += part; });
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text }));
    });
    req.on('error', reject);
    req.end(data);
  }).then(result => {
    for (const secret of [session, key, fakeEnvironment.OPENAI_API_KEY]) {
      assert.ok(!JSON.stringify(result).includes(secret), 'Leaked sensitive text in HTTP reply');
    }
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal(result.headers['access-control-allow-origin'], undefined);
    return result;
  });
}

async function api(route, body, expected = 200, headers = {}) {
  const response = await request('/api/' + route, body, headers);
  assert.equal(response.status, expected, route + ' returned ' + response.status +
    (response.status >= 400 ? ' ' + response.text.slice(0, 200) : ''));
  assert.match(response.headers['content-type'], /^application\/json/);
  const result = JSON.parse(response.text);
  if (expected >= 400) assert.ok(result.error);
  return result;
}

// Synthetic silence, mono PCM16. No device access or recorded data.
function wave(rate = 16000, samples = 3200) {
  const bytes = Buffer.alloc(44 + samples * 2);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(rate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(samples * 2, 40);
  return bytes;
}

test('only embedded resources are served, with restrictive browser headers', async () => {
  const index = await request('/');
  assert.equal(index.status, 200);
  assert.match(index.headers['content-type'], /^text\/html/);
  const icon=await request('/favicon.ico');
  assert.equal(icon.status,200);
  assert.equal(icon.headers['content-type'],'image/x-icon');
  assert.equal(index.text, fs.readFileSync(path.join(root, 'web', 'index.html'), 'utf8'));
  const js = await request('/segments.js');
  assert.equal(js.status, 200);
  assert.match(js.headers['content-type'], /^text\/javascript/);
  assert.equal(js.text, fs.readFileSync(path.join(root, 'web', 'segments.js'), 'utf8'));
  assert.match(js.headers['content-security-policy'], /connect-src 'self'/);
  assert.equal(js.headers['x-frame-options'], 'DENY');
  assert.equal(js.headers['referrer-policy'], 'no-referrer');
  assert.match(js.headers['permissions-policy'], /microphone=\(self\)/);
  assert.equal((await request('/src/Server.cs')).status, 404);
  assert.equal((await request('/api/state')).status, 404);
  assert.equal((await request('/segments.js', undefined, { Host: 'localhost' })).status, 403);
});

test('POST requires the launch token, exact loopback host and same origin', async () => {
  assert.deepEqual(await api('state', {}), { key: 'none' });
  for (const headers of [{ Host: 'localhost:' + address.port }, { Origin: 'null' },
    { Origin: 'http://localhost:' + address.port }, { Origin: '' },
    { 'X-Session': '' }, { 'X-Session': randomUUID() }]) {
    await api('key', { key }, 403, headers);
  }
  assert.deepEqual(await api('state', {}), { key: 'none' });
  await api('unknown', {}, 404);
});

test('malformed JSON, wrong media type and oversized payloads are rejected', async () => {
  await api('key', '{', 400);
  await api('key', { key }, 400, { 'Content-Type': 'text/plain' });
  await api('review', {}, 400);
  await api('live', {}, 413, { 'Content-Length': 65537 });
  await api('review', wave(), 413, { 'Content-Length': 1344045 });
});

test('no environment key, local key validation, in-memory use and removal', async () => {
  await api('key', { key: '' });
  await api('live', offer, 401, { 'X-Task': randomUUID() });
  await api('review', wave(), 401, { 'X-Task': randomUUID(), 'X-Accent': 'US' });
  for (const invalid of ['short', key + '\r\ninvalid', 'x'.repeat(512)]) {
    await api('key', { key: invalid }, 400);
  }
  assert.deepEqual(await api('key', { key }), { key: 'memory' });
  assert.deepEqual(await api('state', {}), { key: 'memory' });
  assert.deepEqual(await api('key', { key: '' }), { key: 'none' });
  await api('live', offer, 401, { 'X-Task': randomUUID() });
});

test('remember=yes writes a DPAPI blob in the isolated server vault, clear removes it', async () => {
  const file = path.join(harness, 'openai-key.dpapi');
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(await api('key', { key, remember: 'yes' }), { key: 'stored' });
  assert.deepEqual(await api('state', {}), { key: 'stored' });
  const blob = fs.readFileSync(file);
  assert.ok(blob.length > key.length);
  assert.ok(!blob.includes(key) && !blob.includes(Buffer.from(key, 'utf16le')));
  await api('key', { key: 'short', remember: 'yes' }, 400);
  assert.deepEqual(fs.readFileSync(file), blob);
  assert.deepEqual(await api('key', { key: '' }), { key: 'none' });
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(await api('state', {}), { key: 'none' });
  await api('live', offer, 401, { 'X-Task': randomUUID() });
});

function practice(hour) {
  const id = '20261213-' + hour + '0000-' + randomUUID().replaceAll('-', '').slice(0, 12);
  return {
    id, revision: 1, final: false, started: '2026-12-13T' + hour + ':00:00.000Z',
    mode: 'live', scene: '咖啡店', voice: 'gleam', pace: 'natural',
    duration: 12, liveSeconds: 11.5, unconfirmed: false, skipped: 0,
    lines: [{ ms: 100, role: 'user', text: 'A little coffee, please.' },
      { ms: 3000, role: 'assistant', text: 'Would you like milk?' }],
    // COFfee is the TestHost canary. Including practice text in a delivery command fails the stub.
    reviews: [{ ms: 1700, seconds: 1.5, quote: 'coffee', tip: '首音节重读。', drill: 'A little COFfee, please.',
      focus: '词重音', detail: '试着把首音节拉长。', heard: 'A little coffee, please.', inputTokens: 100, outputTokens: 20 }]
  };
}

function study(action, id, expected) { return api('study', { action, id }, expected); }

async function reportReady(id) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const { delivery } = await study('status', id);
    if (delivery === 'ready') return;
    assert.ok(['queued', 'sending', 'waiting', 'analyzing'].includes(delivery), 'Unexpected report state: ' + delivery);
    await delay(20);
  }
  assert.fail('The offline report was not written');
}

test('study access checks, schema, path and size limits reject unsafe records before saving', async () => {
  const draft = practice('08');
  await api('study', { action: 'list' }, 403, { 'X-Session': '' });
  await api('journal', draft, 403, { Origin: 'null' });
  await api('journal', draft, 413, { 'Content-Length': 4194305 });
  await api('journal', '{', 400);
  await api('journal', { ...draft, key }, 400);
  await api('journal', { ...draft, reviews: [{ ...draft.reviews[0], wav: 'forbidden' }] }, 400);
  await api('journal', { ...draft, id: '../not-an-id' }, 400);
  for (const action of ['read', 'send', 'status', 'seal', 'folder', 'save', 'unknown','detail','detailSend','detailRetry']) {
    await study(action, '../not-an-id', 400);
  }
  assert.deepEqual(await study('list'), { items: [] });
});

test('paused delivery, revision guards, manual sending and report readback', async () => {
  const prefs = await study('prefs');
  assert.ok(prefs.linked && prefs.automatic);
  assert.match(prefs.link, /^codex:\/\/threads\/[0-9a-f-]{36}$/);
  const paused = { ...prefs, automatic: false };
  assert.deepEqual(await study('pause'), paused);
  assert.deepEqual(await study('prefs'), paused);
  const draft = practice('09');
  const { id } = draft;
  const local = { id, saved: true, final: false, meaningful: true, delivery: 'local' };
  assert.deepEqual(await api('journal', draft), local);
  await study('send', id, 400);
  await study('detailSend',id,400);
  const revision = { ...draft, revision: 3, duration: 21 };
  assert.deepEqual(await api('journal', revision), local);
  assert.deepEqual(await api('journal', { ...draft, revision: 2, final: true }), { ...local, saved: false });
  assert.deepEqual(await study('read', id), { data: { record: revision, report: '' }, delivery: 'local' });
  const final = { ...revision, revision: 4, final: true };
  assert.deepEqual(await api('journal', final), { ...local, final: true });
  assert.deepEqual(await api('journal', { ...draft, revision: 5 }), { ...local, final: true, saved: false });
  assert.deepEqual(await study('status', id), { delivery: 'local' });
  const dir = path.join(harness, '学习记录', id);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '数据.json'), 'utf8')), final);
  assert.match(fs.readFileSync(path.join(dir, '练习记录.md'), 'utf8'), /Would you like milk/);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['数据.json', '练习记录.md'].sort());
  assert.deepEqual(await study('send', id), { delivery: 'sending' });
  await reportReady(id);
  const report = fs.readFileSync(path.join(dir, '学习报告.md'), 'utf8');
  assert.match(report, /模拟学习报告/);
  assert.deepEqual(await study('read', id), { data: { record: final, report }, delivery: 'ready' });
  assert.deepEqual(await study('send', id), { delivery: 'ready' });
  assert.deepEqual(await study('retry', id), { delivery: 'ready' });
  assert.deepEqual(await study('detail',id),{delivery:'local',report:''});
  assert.equal((await study('detailSend',id)).delivery,'sending');
  for(let i=0;i<80&&(await study('detail',id)).delivery!=='ready';i++)await delay(25);
  assert.match((await study('detail',id)).report,/生词与搭配/);
  assert.equal((await study('detailSend',id)).delivery,'ready');
  assert.equal((await study('detailRetry',id)).delivery,'ready');
  assert.equal((await study('read',id)).data.report,report);
  assert.equal((await study('prefs')).automatic,false);
  assert.deepEqual(await study('enable'), prefs);
  assert.deepEqual(await study('prefs'), prefs);
});

test('only the approved notes reach Live, and disabling memory stops new summaries', async()=>{
  const preview=()=>api('memory',{action:'read'});
  const sample=async()=>(await api('live',{...offer,scene:'#context',context:'injected'},200,{'X-Task':randomUUID()})).context;
  const recent=['2026-12-13 · 上次聊过手冲咖啡。'];
  assert.deepEqual(await preview(),{enabled:true,note:'',recent});
  await api('key',{key});
  await api('memory',{action:'save',enabled:'on',note:'hello'},400);
  await api('memory',{action:'save',enabled:'yes',note:'a'.repeat(301)},400);
  await api('memory',{action:'forget'},403,{'X-Session':'denied'});
  const note='周末喜欢烘焙。\nEnglish "baking".';
  assert.deepEqual(await api('memory',{action:'save',enabled:'yes',note}),{enabled:true,note,recent});
  assert.deepEqual(JSON.parse(await sample()),{background:note,recent});
  await api('memory',{action:'save',enabled:'no',note});
  assert.equal(await sample(),null);
  const item={...practice('08'),final:true};
  await api('journal',item);await reportReady(item.id);
  assert.ok(!fs.existsSync(path.join(harness,'学习记录',item.id,'续聊.txt')));
  assert.deepEqual(await api('memory',{action:'forget'}),{enabled:false,note:'',recent:[]});
  assert.deepEqual(await api('memory',{action:'save',enabled:'yes',note:''}),{enabled:true,note:'',recent:[]});
  assert.equal(await sample(),null);
  assert.ok((await study('read',item.id)).data.report);
});

test('automatic reporting isolates solo reviews, empty sessions and large exit snapshots', async () => {
  await study('enable');
  const solo = { ...practice('10'), mode: 'solo', scene: '独立跟练', lines: [], final: true, liveSeconds: 0 };
  const empty = { ...practice('11'), lines: [{ ms: 1, role: 'assistant', text: 'Hello!' }], reviews: [], final: true };
  const large = { ...practice('12'), reviews: [],
    lines: [{ ms: 1, role: 'user', text: 'Please repeat. '.repeat(5000) }] };
  assert.equal((await api('journal', solo)).delivery, 'sending');
  await reportReady(solo.id);
  assert.ok(!fs.existsSync(path.join(harness,'学习记录',solo.id,'续聊.txt')));
  await study('detailSend',solo.id,400);
  assert.deepEqual(await api('journal', empty), { id: empty.id, saved: true, final: true, meaningful: false, delivery: 'local' });
  await study('send', empty.id, 400);
  assert.equal((await api('journal', large)).final, false);
  assert.deepEqual(await study('seal', large.id),
    { id: large.id, final: true, saved: true, meaningful: true, delivery: 'sending' });
  await reportReady(large.id);
  assert.equal((await study('seal', large.id)).saved, false);
  assert.deepEqual((await study('read', large.id)).data.record,
    { ...large, final: true, revision: 2, unconfirmed: true });
  assert.deepEqual((await study('read', solo.id)).data.record, solo);
  assert.deepEqual(await study('read', empty.id), { data: { record: empty, report: '' }, delivery: 'local' });
  const ids = [large.id, empty.id, solo.id];
  const rows = (await study('list')).items.filter(row => ids.includes(row.id));
  assert.deepEqual(rows.map(row => row.id), ids);
  assert.deepEqual(rows.map(row => row.hasReport), [true, false, true]);
  assert.deepEqual(rows.map(row => row.meaningful), [true, false, true]);
  assert.deepEqual(rows.map(row => row.reviewCount), [0, 0, 1]);
  assert.ok(rows.every(row => row.final));
});

test('optional detail compares only earlier shared conversations and leaves local-only records alone', async()=>{
  const older={...practice('18'),final:true},local={...practice('19'),final:true},selected={...practice('20'),final:true};
  await study('enable');await api('journal',older);await reportReady(older.id);
  await study('pause');await api('journal',local);await api('journal',selected);
  assert.equal((await study('detailSend',selected.id)).delivery,'sending');
  for(let i=0;i<80&&(await study('detail',selected.id)).delivery!=='ready';i++)await delay(25);
  assert.equal((await study('detail',selected.id)).delivery,'ready');
  assert.equal((await study('status',selected.id)).delivery,'local');
  assert.equal((await study('detail',local.id)).delivery,'local');
  assert.deepEqual(fs.readdirSync(path.join(harness,'学习记录',local.id)).sort(),['数据.json','练习记录.md'].sort());
  await study('enable');
});

test('post-call endpoint accepts one six-minute WAV, finalizes once, and writes only text', async () => {
  await api('key',{key});
  await study('enable');
  const row={...practice('16'),reviews:[],duration:800};
  const metadata=Buffer.from(JSON.stringify(row));
  const header=Buffer.alloc(4);header.writeUInt32LE(metadata.length);
  const headers={'Content-Type':'application/octet-stream','X-Task':randomUUID(),'X-Accent':'US','X-Sampled':'yes'};
  await api('overview',Buffer.concat([header,metadata,wave(8000,360*8000+1)]),400,headers);
  const packet=Buffer.concat([header,metadata,wave(24000,360*24000)]);
  assert.equal((await api('overview',packet,200,headers)).delivery,'analyzing');
  await reportReady(row.id);
  const {data}=await study('read',row.id);
  assert.equal(data.record.final,true);
  assert.deepEqual(data.record.lines,row.lines);
  assert.equal(data.record.reviews.length,1);
  assert.equal(data.record.reviews[0].seconds,360);
  assert.match(data.record.reviews[0].detail,/抽样/);
  assert.equal(data.record.reviews[0].drill,'');
  assert.equal((await api('overview',Buffer.concat([header,metadata,wave()]),200,headers)).delivery,'ready');
});

test('singing accepts bounded WAV and evidence only, records contain measurements only', async()=>{
  const headers={'X-Task':randomUUID(),'Content-Type':'application/octet-stream'};
  function packet(text,seconds){
    const info=Buffer.from(text),size=Buffer.alloc(4);size.writeUInt32LE(info.length);
    return Buffer.concat([size,info,wave(24000,seconds*24000)]);
  }
  await api('key',{key});
  const result=await api('singing',packet('选段偏低',60),200,headers);
  assert.match(result.summary,/模拟演唱点评/);
  await api('singing',packet('x'.repeat(1201),1),400,headers);
  // Header checks run before the TCP handler reads a body. Do not keep
  // writing megabytes after the server has already sent its rejection.
  await api('singing',Buffer.alloc(0),413,{...headers,'Content-Length':2884851});
  await api('singing',packet('',60.01),400,headers);
  await api('singing',Buffer.alloc(0),403,{...headers,'X-Session':'no'});
  const params={action:'save',song:'a'.repeat(64),id:randomUUID(),start:0,end:5000,
    shift:0,inTune:75,median:20,bias:-12,matched:4000,coverage:80};
  await api('song-history',{...params,song:'../bad'},400);
  await api('song-history',{...params,inTune:101},400);
  const saved=await api('song-history',params);
  assert.deepEqual(await api('song-history',params),saved);
  assert.equal(saved.items.length,1);
  assert.equal(saved.items[0].bias,-12);
  assert.deepEqual(Object.keys(saved.items[0]).sort(),['bias','coverage','date','end','inTune','matched','median','shift','start']);
  assert.deepEqual(await api('song-history',{action:'list',song:params.song}),saved);
});

test('Live validates the task ID, SDP, topic, voice and pace before returning the answer', async () => {
  await api('key', { key });
  await api('live', offer, 400);
  await api('live', offer, 400, { 'X-Task': 'bad-id' });
  const headers = { 'X-Task': randomUUID() };
  for (const change of [{ sdp: 'v=0\r\nm=audio' }, { scene: 'x'.repeat(101) },
    { voice: 'unknown' }, { pace: 'unknown' }]) {
    await api('live', { ...offer, ...change }, 400, headers);
  }
  assert.deepEqual(await api('live', offer, 200, headers), { sdp: 'v=0\r\nmock' });
});

test('review checks audio structure, duration, accent and decoded goal', async () => {
  await api('key', { key });
  const headers = { 'X-Task': randomUUID(), 'X-Accent': 'UK', 'X-Goal': encodeURIComponent('重读 coffee') };
  const stereo = wave();
  stereo.writeUInt16LE(2, 22);
  for (const data of [Buffer.alloc(42), wave(8000, 0), wave(7999), wave(24001), stereo,
    wave().subarray(0, -2), wave(8000, 28 * 8000 + 1)]) {
    await api('review', data, 400, headers);
  }
  await api('review', wave(), 400, { ...headers, 'X-Accent': 'invalid' });
  await api('review', wave(), 400, { ...headers, 'X-Goal': encodeURIComponent('词'.repeat(181)) });
  const result = await api('review', wave(24000, 28 * 24000), 200, headers);
  assert.deepEqual(result, { quote: 'a little coffee', tip: '注意 coffee 的首音节重音。',
    drill: 'A little COFfee, please.', inputTokens: 100, outputTokens: 20 });
});

test('the actual local segmenter produces a clip accepted by the review route', async () => {
  const { SpeechCutter } = await import('../web/segments.js');
  const clips = [];
  const cutter = new SpeechCutter(48000, wav => clips.push(Buffer.from(wav)));
  const samples = new Float32Array(48000 * 3);
  for (let i = 24000; i < 72000; i++) {
    const t = i / 48000;
    samples[i] = (0.1 + 0.06 * Math.sin(8 * Math.PI * t)) * Math.sin(400 * Math.PI * t);
  }
  for (let i = 0; i < samples.length; i += 128) cutter.push(samples.subarray(i, i + 128));
  assert.equal(clips.length, 1);
  await api('key', { key });
  const reply = await api('review', clips[0], 200, { 'X-Task': randomUUID(), 'X-Accent': 'US' });
  assert.equal(reply.quote, 'a little coffee');
});

test('safe API failures propagate but unexpected exception details stay private', async () => {
  await api('key', { key });
  const headers = { 'X-Task': randomUUID(), 'X-Accent': 'US' };
  const limited = await api('review', wave(), 429, { ...headers, 'X-Goal': '%23limit' });
  assert.match(limited.error, /限流/);
  await api('live', { ...offer, scene: '#fault' }, 500, headers);
});

for (const route of ['live', 'review']) {
  test(route + ' duplicate rejection, cancellation and task cleanup', async () => {
    await api('key', { key });
    const id = randomUUID();
    const headers = { 'X-Task': id, 'X-Accent': 'US', 'X-Goal': '%23slow' };
    const body = route === 'live' ? { ...offer, scene: '#slow' } : wave();
    // A duplicate conflict proves the slow request is registered without a sleep.
    const pending = [request('/api/' + route, body, headers), request('/api/' + route, body, headers)];
    assert.equal((await Promise.race(pending)).status, 409);
    assert.deepEqual(await api('cancel', { id }), { ok: true });
    const results = await Promise.all(pending);
    assert.deepEqual(results.map(r => r.status).sort(), [409, 504]);
    await api('cancel', { id });
    await api('live', offer, 200, { 'X-Task': id });
  });
}

test('library scans only picker-approved roots, refreshes and revokes access without touching music', async () => {
  const music = path.join(harness, '练习曲');
  const nested = path.join(music, '第一辑', '人声');
  const other = path.join(harness, '练习曲-其他');
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(other);
  // Every byte (including the header) is < 128, so request()'s UTF-8 conversion
  // is reversible and the binary endpoint can be checked byte for byte.
  const wav = wave(8208, 32);
  const full = path.join(music, '小林 - 晴日.wav');
  const otherFile = path.join(other, '未授权.wav');
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const lrc = '[00:00.40]合成练习第一行\r\n[00:02.00]合成练习第二行';
  fs.writeFileSync(full, wav);
  fs.writeFileSync(otherFile, wav);
  fs.writeFileSync(path.join(music, '小林 - 晴日.lrc'), '\ufeff' + lrc + '\r\n');
  fs.writeFileSync(path.join(music, '小林 - 晴日.png'), Buffer.from(image, 'base64'));
  fs.writeFileSync(path.join(nested, '小林 - 晴日.WAV'), wav);
  fs.writeFileSync(path.join(nested, '别的歌.lrc'), '不应显示');
  fs.writeFileSync(path.join(nested, '空文件.mp3'), '');
  fs.writeFileSync(path.join(music, '其他文件.txt'), 'ignored');
  const lib = (action, fields = {}, expected = 200, headers = {}) =>
    api('library', { action, ...fields }, expected, headers);
  await lib('pick', {}, 403, { 'X-Session':'wrong' });
  await lib('list', {}, 403, { Origin:'https://example.invalid' });
  assert.deepEqual((await lib('list')).folders, []);
  assert.deepEqual(await lib('settings'), { online:false });
  await lib('lookup', { seconds:'3', title:'晴日' }, 400, { 'X-Task':randomUUID() });
  const picked = await lib('pick', { path:other });
  assert.equal(picked.folders.length, 1);
  const [folder] = picked.folders;
  assert.equal(folder.name, '练习曲');
  assert.equal(folder.missing, false);
  assert.equal((await lib('pick')).folders.length, 1);
  assert.equal(picked.songs.length, 2);
  assert.ok(picked.skipped >= 1);
  assert.ok(!JSON.stringify(picked).includes(path.basename(harness)));
  const first = picked.songs.find(s => s.cover);
  const second = picked.songs.find(s => !s.cover);
  for (const song of [first,second]) {
    assert.equal(song.title, '晴日');
    assert.equal(song.artist, '小林');
    assert.equal(song.folder, folder.id);
    assert.match(song.id, /^[0-9a-f]{32}$/);
    assert.equal(path.basename(song.file), song.file);
  }
  assert.notEqual(first.id, second.id);
  const song = first.id;
  const info = await lib('info', { song });
  assert.equal(info.lyrics, lrc);
  assert.equal(info.cover, 'data:image/png;base64,' + image);
  assert.equal((await lib('cover', { song })).cover, info.cover);
  assert.equal((await lib('info', { song:second.id })).lyrics, '');
  const audio = await request('/api/song-file', { song });
  assert.equal(audio.status, 200);
  assert.match(audio.headers['content-type'], /^application\/octet-stream/);
  assert.deepEqual(Buffer.from(audio.text), wav);
  await api('song-file', { song }, 403, { 'X-Session':'bad' });
  for (const invalid of [full, otherFile, '../未授权.wav', folder.id, '0'.repeat(32)]) {
    await api('song-file', { song:invalid }, 400);
    await lib('info', { song:invalid }, 400);
    await lib('cover', { song:invalid }, 400);
  }

  for (const name of ['  ', 'A'.repeat(41), 'A\nB']) await lib('create', { name }, 400);
  const [{id}] = (await lib('create', { name:'练习 A' })).lists;
  await lib('create', { name:'练习 a' }, 400);
  await lib('add', { id, song:otherFile }, 400);
  await lib('add', { id, song });
  assert.deepEqual((await lib('add', { id,song })).lists[0].songs, [song]);
  assert.equal((await lib('rename', { id,name:'复习' })).lists[0].name, '复习');
  const extra = path.join(nested, '小夏 - 夜色.wav');
  fs.writeFileSync(extra, wav);
  const refreshed = await lib('list');
  assert.deepEqual(refreshed.lists, [{id,name:'复习',songs:[song]}]);
  assert.equal(refreshed.songs.length, 3);
  const night = refreshed.songs.find(s => s.title === '夜色');
  fs.unlinkSync(extra);
  await api('song-file', { song:night.id }, 400);
  assert.equal((await lib('list')).songs.length, 2);
  assert.deepEqual((await lib('remove', { id,song })).lists[0].songs, []);
  assert.deepEqual((await lib('delete', { id })).lists, []);
  const removed = await lib('removeFolder', { id:folder.id });
  assert.deepEqual(removed.songs, []);
  assert.deepEqual(removed.folders, []);
  await api('song-file', { song }, 400);
  await lib('info', { song }, 400);
  assert.deepEqual(fs.readFileSync(full), wav);
  assert.deepEqual(fs.readFileSync(otherFile), wav);
});
