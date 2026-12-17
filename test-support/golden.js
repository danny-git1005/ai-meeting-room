// golden 檔：重構前在原始程式上錄下來（UPDATE_GOLDEN=1 node --test），之後每次測試都要逐字一樣
'use strict';
const fs = require('fs'), path = require('path'), assert = require('assert');

const DIR = path.join(__dirname, '..', 'test', 'golden');

function checkGolden(name, actual) {
  const file = path.join(DIR, name + '.json');
  const text = JSON.stringify(actual, null, 2) + '\n';
  if (process.env.UPDATE_GOLDEN === '1') {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(file, text);
    return;
  }
  if (!fs.existsSync(file)) throw new Error(`沒有 golden 檔 ${file}（要先在原始程式上用 UPDATE_GOLDEN=1 錄下來）`);
  const want = JSON.parse(fs.readFileSync(file, 'utf8'));
  // 逐項比對，失敗時才看得出是哪一個案例不一樣
  if (Array.isArray(want) && Array.isArray(actual)) {
    for (let i = 0; i < Math.max(want.length, actual.length); i++) assert.deepStrictEqual(actual[i], want[i], `${name} 第 ${i} 項（${want[i]?.case || actual[i]?.case || ''}）跟 golden 不一樣`);
  } else if (want && typeof want === 'object' && actual && typeof actual === 'object') {
    for (const k of new Set([...Object.keys(want), ...Object.keys(actual)])) assert.deepStrictEqual(actual[k], want[k], `${name}.${k} 跟 golden 不一樣`);
  } else assert.deepStrictEqual(actual, want);
}

module.exports = { checkGolden };
