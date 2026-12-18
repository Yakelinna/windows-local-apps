const assert = require('node:assert/strict');

// Uses the test host's synthetic WAV folder and the browser.cjs Playwright harness.
module.exports = async ({page, click, view, has, cap}) => {
  const dialog = page.locator('#libraryDialog');
  const ready = () => page.locator('#libraryDialog[open][aria-busy="false"]').waitFor();
  const closed = () => page.locator('#libraryAction').waitFor({state:'hidden'});
  const target = text => page.locator('#libraryRows .ml-song').filter({hasText:text});
  const list = name => page.locator('#libraryLists button').filter({hasText:name});
  const rows = page.locator('#libraryRows .ml-song');
  const submit = async () => { await click('libraryConfirm'); await closed(); await ready(); };
  const search = async (text, count) => {
    await page.fill('#librarySearch',text);
    assert.equal(await rows.count(),count);
  };
  await click('songMode');
  await click('songLibrary'); await ready();
  if (!await page.locator('#libraryFolders button').count()) {
    await cap('library-empty');
    await click('libraryPick'); await ready();
  }
  await has('libraryFolders','练习曲');
  await page.locator('#libraryFolders button').filter({hasText:'练习曲'}).click();
  await has('libraryRows','晴日');
  await has('libraryRows','夜色');
  await click('libraryRemoveFolder'); await has('libraryDescription','原文件');
  await click('libraryCancel'); await closed();
  assert.equal(await rows.count(),2);
  await click('libraryRefresh'); await ready();
  await search('小林',1); await has('libraryRows','晴日');
  await search('夜色.wav',1); await has('libraryRows','小夏');
  await search('不存在的曲目',0); await has('libraryRows','没有匹配');
  await search('',2);
  await click('libraryCreate'); await view('libraryName');
  await page.fill('#libraryName','    '); await click('libraryConfirm'); await has('libraryError','请输入');
  await page.fill('#libraryName','周末练唱'); await submit();
  await has('libraryHeading','周末练唱');
  await click('libraryRename'); await page.fill('#libraryName','轻声练习'); await submit();
  await has('libraryHeading','轻声练习');
  await click('libraryAll');
  await target('晴日').locator('.ml-add').click();
  await page.selectOption('#libraryTarget',{label:'轻声练习'}); await submit();
  await target('晴日').locator('.ml-cover img').waitFor({state:'attached'});
  await cap('library-songs');
  await list('轻声练习').click();
  assert.equal(await rows.count(),1);
  await target('晴日').locator('.ml-remove').click(); await submit();
  assert.equal(await rows.count(),0);
  await click('libraryDelete'); await has('libraryDescription','原文件'); await submit();
  assert.equal(await list('轻声练习').count(),0);
  assert.equal(await rows.count(),2);
  await click('libraryClose'); await dialog.waitFor({state:'hidden'});
  await click('songLibrary'); await ready();
  await target('晴日').locator('.ml-choose').click();
  await dialog.waitFor({state:'hidden'});
  await has('songStatus','参考旋律已就绪');
  console.log('PASS: library folder, song and filename search, cover, playlist edits and reference song loading');
};
