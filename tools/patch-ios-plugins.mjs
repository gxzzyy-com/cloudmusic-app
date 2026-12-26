// 把 App 内置的原生插件补进 iOS 的 packageClassList。
// 背景：Capacitor 的 `cap copy` 会用「已安装的 npm 插件」重写 ios/App/App/capacitor.config.json，
// 我们自己的 BackgroundAudioPlugin 不是 npm 包，所以每次 copy 之后都会丢，需要在 copy 之后补一次。
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const cfgPath = resolve(here, '../mobile/ios/App/App/capacitor.config.json');
const PLUGINS = ['BackgroundAudioPlugin'];

if (!existsSync(cfgPath)) {
  console.error(`找不到 ${cfgPath}`);
  process.exit(1);
}

const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
const list = new Set(Array.isArray(cfg.packageClassList) ? cfg.packageClassList : []);
const before = list.size;
for (const name of PLUGINS) list.add(name);
cfg.packageClassList = [...list];
writeFileSync(cfgPath, JSON.stringify(cfg, null, '\t') + '\n', 'utf8');

const added = cfg.packageClassList.length - before;
console.log(
  `[patch-ios-plugins] packageClassList = ${cfg.packageClassList.join(', ')}` +
    (added ? `（新增 ${added} 个）` : '（已存在，无需改动）')
);
