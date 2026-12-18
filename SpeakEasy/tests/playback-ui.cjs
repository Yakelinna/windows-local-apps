const fs=require('node:fs'),path=require('node:path');
const assert=require('node:assert/strict');
function fixture(stereo){
  const channels=stereo?2:1,n=24000*6,bytes=n*channels*2;
  const b=Buffer.alloc(44+bytes);
  b.write('RIFF');b.writeUInt32LE(36+bytes,4);b.write('WAVEfmt ',8);
  b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(channels,22);
  b.writeUInt32LE(24000,24);b.writeUInt32LE(48000*channels,28);b.writeUInt16LE(channels*2,32);
  b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(bytes,40);
  let phase=0;
  for(let i=0;i<n;i++){
    const t=i/24000;
    phase+=2*Math.PI*220/24000*2**(([0,4,7,5,4,0][Math.floor(t)])/12);
    const v=(Math.sin(phase)*12500+Math.sin(phase*2)*4200)*(t%1<.92?1:.1);
    for(let c=0;c<channels;c++)
      b.writeInt16LE(Math.round(v+2800*Math.sin(t*2*Math.PI*(c?392:330))),44+(i*channels+c)*2);
  }
  return b;
}
exports.seed=dir=>{
  const folder=path.join(dir,fs.readdirSync(dir).find(name=>name.startsWith('SpeakEasy-Harness-')),'练习曲');
  fs.mkdirSync(folder);
  const file=path.join(folder,'小林 - 晴日');
  fs.writeFileSync(file+'.wav',fixture(true));
  fs.writeFileSync(path.join(folder,'小夏 - 夜色.wav'),fixture(false));
  fs.writeFileSync(file+'.png',Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64'));
  fs.writeFileSync(file+'.lrc','[al:离线合成练习]\n[00:00.00]练习第一句\n[00:01.00]练习第二句\n[00:02.00]练习第三句\n[00:03.70]练习第四句');
};
exports.check=async({page,click,has,cap})=>{
  await has('songAuthor','小林');await has('songAlbum','离线合成练习');
  const current=page.locator('#lyricLines .current');
  assert.match(await current.innerText(),/第一句/);
  const mics=await page.evaluate(()=>stats.get);
  await page.selectOption('#monitorRef','backing');
  await has('songStatus','伴奏已就绪');
  await click('playGuide');await has('playGuide','停止');
  await page.waitForFunction(()=>document.querySelector('#lyricLines .current')?.textContent.includes('第二句'));
  await page.waitForTimeout(250);
  assert.ok(await page.evaluate(()=>document.querySelector('#songStatus').getBoundingClientRect().bottom<=innerHeight));
  await cap('backing');
  await click('playGuide');
  await page.locator('#lyricLines button').nth(2).click();await has('songTime','00:02');
  await click('lyricLater');await has('lyricOffset','0.5');
  assert.match(await current.innerText(),/第二句/);
  await click('lyricEarlier');
  assert.match(await current.innerText(),/第三句/);
  assert.equal(await page.evaluate(()=>stats.get),mics);
  await click('songRec');await has('songStatus','录制中');
  await page.evaluate(()=>speak(1.1));await page.waitForTimeout(1250);
  await click('songRec');await page.waitForFunction(()=>!document.querySelector('#playTake').disabled);
  assert.equal(await page.evaluate(()=>audioFixture.stream.active),false);
  const guide={name:'伴奏.wav',mimeType:'audio/wav',buffer:fixture(false)};
  const picker=page.waitForEvent('filechooser');
  await page.selectOption('#monitorRef','custom');
  await (await picker).setFiles(guide);await has('songStatus','独立伴奏已就绪');
  await click('playGuide');await has('playGuide','停止');
  await page.selectOption('#monitorRef','off');await has('guideHint','Apple Music');
  assert.ok(await page.locator('#playGuide').isHidden());
  await page.setInputFiles('#lyricFile',{name:'test.lrc',mimeType:'text/plain',
    buffer:Buffer.from('[00:00.000]<script>内容</script>\n[00:01.00]第二个测试句')});
  await has('lyricLines','<script>内容</script>');
  assert.equal(await page.locator('#lyricLines script').count(),0);
  await click('songFind');await page.fill('#lookupArtist','合成歌手');
  await page.keyboard.press('Escape');
  page.once('dialog',d=>d.dismiss());await click('autoMetadata');
  assert.ok(!await page.isChecked('#autoMetadata'));
  const lookups=[];
  await page.route('**/api/library',route=>{
    const params=route.request().postDataJSON();
    if(params.action!=='lookup')return route.continue();
    lookups.push(params);
    return route.fulfill({json:{source:'LRCLIB',artist:'合成歌手',album:'模拟专辑',lyrics:'[00:00.0]自动匹配的测试行',cover:'',error:false}});
  });
  await click('songFind');await page.fill('#lookupArtist','合成歌手');await click('doLookup');
  await has('lyricLines','自动匹配的测试行');
  assert.equal(lookups[0].once,'yes');assert.equal(lookups[0].artist,'合成歌手');
  assert.ok(!await page.isChecked('#autoMetadata'));
  await click('songLibrary');
  await page.locator('#libraryDialog[aria-busy="false"]').waitFor();
  await page.fill('#librarySearch','合成歌手');await has('libraryRows','晴日');
  assert.equal(await page.locator('#libraryRows .ml-song').count(),1);
  await click('libraryClose');
  await click('resetSong');
  await page.setInputFiles('#refFile',guide);await has('songStatus','参考旋律已就绪');
  assert.equal(lookups.length,1);
  page.once('dialog',d=>d.accept());await click('autoMetadata');await has('songSource','LRCLIB');
  assert.equal(lookups.length,2);assert.equal(lookups[1].once,'no');
  assert.deepEqual(Object.keys(lookups[1]).sort(),['action','album','artist','cover','lyrics','once','seconds','title']);
  await click('autoMetadata');
  await page.selectOption('#monitorRef','backing');await has('songStatus','单声道');
  assert.equal(await page.evaluate(()=>stats.get),mics+1);
  await click('resetSong');await click('liveMode');
  console.log('PASS: synced lyrics, seek, delay, stereo backing, recording, custom/off modes, mono warning, opt-in lookup, library match cache and text-only LRC');
};
