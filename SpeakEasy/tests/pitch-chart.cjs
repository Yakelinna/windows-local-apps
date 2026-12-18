// Run with NODE_PATH pointing to Playwright. Uses generated MIDI frames only.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const path = require('node:path');
const fs = require('node:fs');
const web = file => path.join(__dirname, '../web', file);
const near = (actual, expected, tolerance = .07) => assert.ok(Math.abs(actual - expected) < tolerance,
  'expected ' + expected + ', got ' + actual);

async function check() {
  const browser = await chromium.launch({
    executablePath: process.env.BROWSER_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    headless: true, env: {...process.env, OPENAI_API_KEY:''},
    args:['--disable-background-networking','--disable-component-update','--no-first-run']
  });
  try {
    const page = await browser.newPage({viewport:{width:1080,height:440},locale:'zh-CN',offline:true});
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => route.abort());
    await page.setContent('<section class="panel" style="margin:28px;padding:20px"><div id="chart"></div></section>');
    for (const file of ['style.css','pitch-chart.css']) await page.addStyleTag({path:web(file)});
    await page.addScriptTag({type:'module',content:fs.readFileSync(web('pitch-chart.js'),'utf8') +
      '\nwindow.ChartConstructor = PitchChart;'});
    await page.waitForFunction(() => window.ChartConstructor);
    await page.evaluate(() => {
      window.seeks = []; window.ranges = [];
      window.chart = new ChartConstructor(document.querySelector('#chart'), t => seeks.push(t),
        (a,b) => ranges.push([a,b]));
      window.make = (duration=24) => {
        const hop = .03, n = Math.ceil(duration / hop);
        const times = Float32Array.from({length:n}, (_,i) => i * hop);
        const tones = [60,62,64,67,65,64,62,60,62,64,62,60];
        const midi = times.map(t => {
          const a = t % 1;
          if (t > 5 && t < 7 || a > .94) return 0;
          return tones[Math.floor(t) % tones.length] - .65 * Math.exp(-18 * a) + .11 * Math.sin(t * 27);
        });
        const issues = [{start:2.16,end:2.76},{start:9.12,end:9.81},{start:15.16,end:15.77}];
        const sung = midi.map((m,i) => {
          const t = times[i];
          if (!m) return 0;
          return m + Math.sin(t * 10) * .24 + .18 + (issues.some(r => r.start < t && r.end > t) ? -1.21 : 0);
        });
        const cents = sung.map((s,i) => s ? (s - midi[i]) * 100 : NaN);
        window.ref = {duration,hop,midi};
        window.take = {duration,hop,midi:sung};
        window.comparison = {hop,times,reference:midi,sung,issues,cents,transpose:0,octave:0};
        chart.setData(ref,take,comparison);
      };
    });
    async function shot(name) {
      if (process.env.PITCH_SHOTS) await page.screenshot({path:path.join(process.env.PITCH_SHOTS,name+'.png')});
    }
    assert.ok(await page.isVisible('.pv-blank'));
    assert.ok(await page.isDisabled('.pv-more'));
    await shot('empty');
    await page.evaluate(() => make());
    const stage = page.locator('.pv-stage');
    const area = await stage.boundingBox();
    const y = area.y + 90;
    const position = t => area.x + 43 + t / 24 * (area.width - 62);
    const colors = await page.evaluate(() => {
      const plot = document.querySelector('.pv-plot'), ctx = plot.getContext('2d');
      function column(t) {
        const x = Math.round(43 + t / 24 * (plot.width - 62));
        const data = ctx.getImageData(x-1, 0, 3, plot.height - 23).data;
        let red=false, blue=false, violet=false;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i+3] < 150) continue;
          red ||= data[i] > data[i+2] + 55;
          blue ||= data[i] < 70 && data[i+2] > 160;
          violet ||= data[i] > 97 && data[i] < 172 && data[i+1] < 145 && data[i+2] > 190;
        }
        return {red,blue,violet};
      }
      return [column(2.45),column(3.45),column(6)];
    });
    assert.ok(colors[0].red && colors[0].violet, 'sustained error and reference rendered');
    assert.ok(colors[1].blue && colors[1].violet && !colors[1].red, 'ordinary difference stays blue');
    assert.deepEqual(colors[2], {red:false,blue:false,violet:false});
    await page.mouse.move(position(2.45),y);
    assert.match(await page.innerText('.pv-tip'), /偏低.*音分/);
    await page.mouse.click(position(4),y);
    near(await page.evaluate(() => seeks[0]),4);
    const drag = async (a,b) => {
      await page.mouse.move(position(a),y);
      await page.mouse.down();
      await page.mouse.move(position(b),y,{steps:8});
      await page.mouse.up();
    };
    await drag(12,8);
    const range = await page.evaluate(() => ranges.at(-1));
    near(range[0],8); near(range[1],12);
    await drag(12,13);
    near(await page.evaluate(() => ranges.at(-1)[1]),13);
    await page.mouse.move(position(9.4),y);
    await shot('selection');
    await page.click('.pv-fit');
    near(await page.evaluate(() => chart.to-chart.from),5,.12);
    await page.click('.pv-clear');
    assert.deepEqual(await page.evaluate(() => ranges.at(-1)),[null,null]);
    await page.evaluate(() => chart.setTime(19));
    assert.ok(await page.isVisible('.pv-head'));
    await page.click('.pv-full');
    await stage.focus();
    await page.keyboard.press('ArrowLeft');
    near(await page.evaluate(() => seeks.at(-1)),18.5);
    await page.evaluate(() => {
      make(360);
      chart.setTime(25);
      chart.setRange(22,27);
      chart.zoomTo(20,30);
    });
    assert.equal(await page.innerText('.pv-scale'),'36×');
    await shot('zoomed');
    const nav = await page.locator('.pv-nav').boundingBox();
    await page.mouse.click(nav.x+nav.width/2,nav.y+8);
    near(await page.evaluate(() => (chart.to+chart.from)/2),180,.5);
    await page.click('.pv-less');
    near(await page.evaluate(() => chart.to-chart.from),20);
    await page.click('.pv-more');
    near(await page.evaluate(() => chart.to-chart.from),10);
    await page.setViewportSize({width:470,height:520});
    await page.waitForFunction(() => chart.w < 440);
    assert.ok(await page.evaluate(() => chart.root.scrollWidth <= chart.root.clientWidth));
    await shot('narrow');
    // Exercise the production comparison, including a partial recording,
    // transposition, a low-confidence frame and one sustained sharp note.
    const {comparePitch} = await import('../web/pitch.js');
    const hop = .03;
    const ref = {duration:12, hop, midi:new Float32Array(400).fill(60), confidence:new Float32Array(400).fill(1)};
    ref.confidence[99] = .15;
    const take = {duration:6, hop, midi:new Float32Array(200).fill(73)};
    take.midi.fill(74, 70, 115);
    const comparison = await comparePitch(ref, take, {start:3,end:9,transpose:1,octave:'auto'});
    assert.equal(comparison.octave,1);
    assert.ok(comparison.issues.length);
    const toPlain = track => Object.fromEntries(Object.entries(track).map(([k,v]) =>
      [k,ArrayBuffer.isView(v) ? Array.from(v) : v]));
    const result = await page.evaluate(([ref,take,comparison]) => {
      chart.setData(ref,take,comparison);
      chart.hover(6);
      return {quiet:chart.a.at(99), target:chart.a.at(160), outside:chart.b.at(chart.b.index(2)),
        inside:chart.b.at(chart.b.index(6)), red:chart.b.off.some(Boolean)};
    }, [ref,take,comparison].map(toPlain));
    assert.equal(result.quiet,0);
    assert.equal(result.target,73);
    assert.equal(result.outside,0);
    assert.ok(result.inside >= 73 && result.red);
    assert.match(await page.innerText('.pv-legend'), /\+13 半音/);
    await shot('partial');
    await page.evaluate(() => {
      chart.setData(ref);
      chart.setData(null,take);
      chart.setData({duration:3, hop:.03, midi:new Float32Array(100)});
    });
    assert.match(await page.innerText('.pv-blank'), /没有清晰/);
    await page.evaluate(() => { chart.setData(null); chart.destroy(); });
    assert.equal(await page.locator('#chart>*').count(),0);
    assert.deepEqual(errors,[]);
    console.log('PASS: offline pitch graph, gaps, deviation, hover, seeking, looping, resizing, zoom, navigation, cleanup');
  } finally { await browser.close(); }
}
check().catch(e => { console.error(e); process.exitCode = 1; });
