const assert=require('node:assert/strict');
function track(name,offset=0) {
  const n=24000*4,data=Buffer.alloc(44+2*n);
  data.write('RIFF');data.writeUInt32LE(36+n*2,4);data.write('WAVEfmt ',8);
  data.writeUInt32LE(16,16);data.writeUInt16LE(1,20);data.writeUInt16LE(1,22);
  data.writeUInt32LE(24000,24);data.writeUInt32LE(48000,28);data.writeUInt16LE(2,32);
  data.writeUInt16LE(16,34);data.write('data',36);data.writeUInt32LE(2*n,40);
  let phase=0;
  for(let i=0;i<n;i++){
    const t=i/24000;
    phase+=2*Math.PI*220/24000*2**(([0,3+offset,5,3,0][Math.floor(t/.8)]||0)/12);
    data.writeInt16LE(Math.round((Math.sin(phase)*9500+Math.sin(phase*2)*3100)*(t%.8<.72?1:0)),44+2*i);
  }
  return {name,mimeType:'audio/wav',buffer:data};
}
module.exports=async({page,click,view,has,cap})=>{
  const uploads=[];
  page.on('request',r=>{if(r.url().endsWith('/api/singing'))uploads.push(r.postDataBuffer());});
  await click('songMode');await view('pitchView');await cap('sing');
  await click('songDemo');await has('songStatus','合成示例');
  await cap('demo-score');
  assert.ok(await page.locator('#songIssues button').count()>=2);
  await page.locator('#songIssues button').first().click();
  await has('playTake','停止');
  await click('resetSong');await page.setInputFiles('#refFile',track('sample.wav'));
  await has('songStatus','参考旋律已就绪');
  await page.selectOption('#refKind','solo');await has('songStatus','参考旋律已就绪');
  await page.setInputFiles('#takeFile',track('mine.wav',1));
  await has('songStatus','对齐完成');await click('songSave');await has('songRows','典型偏差');
  await click('playRef');await has('playRef','停止');await click('playRef');
  await click('playTake');await has('playTake','停止');await click('playTake');
  assert.equal(uploads.length,0);
  page.once('dialog',d=>d.dismiss());await click('songCoach');assert.equal(uploads.length,0);
  page.once('dialog',d=>d.accept());await click('songCoach');await has('songFeedback','模拟演唱点评');
  assert.equal(uploads.length,1);
  const packet=uploads[0],p=4+packet.readUInt32LE(0);
  assert.ok(packet.subarray(p).equals(track('mine.wav',1).buffer));
  assert.ok(!packet.subarray(4,p).toString().includes('sample.wav'));
  await cap('sing-result');await click('resetSong');
  await page.evaluate(()=>stats.mode='normal');
  await click('songRec');await has('songStatus','录制中');
  await page.evaluate(()=>speak(1.1));await page.waitForTimeout(1350);await click('songRec');
  await has('songStatus','已绘制');assert.equal(await page.evaluate(()=>audioFixture.stream.active),false);
  const download=page.waitForEvent('download');await click('saveAudio');const file=await download;
  assert.ok(file.suggestedFilename().endsWith('.wav'));
  await click('songRec');await has('songStatus','录制中');await click('songCancel');await has('songStatus','取消');
  assert.equal(await page.evaluate(()=>audioFixture.stream.active),false);
  assert.equal(uploads.length,1);
  await click('resetSong');await click('liveMode');await view('start');
  console.log('PASS: song import, real Worker extraction and alignment, example deviations, history, two playbacks, recording and cleanup, consent and isolated audio');
};
