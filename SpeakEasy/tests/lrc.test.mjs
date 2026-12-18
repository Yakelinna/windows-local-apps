import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseLyrics,atTime} from '../web/lrc.js';

test('LRC fractions, repeat stamps, translations, tags and global offset',()=>{
  const {rows,artist,title,album}=parseLyrics('\ufeff[ar:歌手]\r\n[ti:名称]\n[al:专辑]\n[00:04.5][00:01.20]字\n[00:01:200]译\n[offset:+200]\n[00:06.025]<00:06.15>末');
  assert.equal(artist,'歌手');assert.equal(title,'名称');assert.equal(album,'专辑');
  assert.deepEqual(rows.map(v=>[Math.round(v.time*1000),v.label]),[[1000,'字  /  译'],[4300,'字'],[5825,'末']]);
  for(const [t,i] of [[0,-1],[1,0],[4.29,0],[4.3,1],[7,2],[1.1,0]])assert.equal(atTime(rows,t),i);
});
test('no artificial timing for text, malformed tags, empty and blank lyrics',()=>{
  const {rows,plain}=parseLyrics('[by:metadata]\n第一行\r\n[00:60]越界\n[00:03.40]  \n第二行');
  assert.equal(rows.length,0);
  assert.deepEqual(plain,['第一行','[00:60]越界','第二行']);
  assert.equal(atTime([],0),-1);
  assert.deepEqual(parseLyrics().plain,[]);
});
test('negative offset shifts forward and extremely long input is bounded',()=>{
  const {rows}=parseLyrics('[offset:-500]\n[00:00]最早\n'+'[00:02]去重\n'.repeat(10000));
  assert.equal(rows[0].time,.5);assert.equal(rows.length,2);
  assert.equal(parseLyrics('long\n'.repeat(4000)).plain.length,2500);
});
