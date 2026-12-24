# 微信读书（WeRead）

把微信读书里有划线或想法的书同步成一份 Forsion 数据库「书架」。画廊里看封面、状态和进度，点开一本书，上面是留给你写的「我的笔记」，下面是按章节排好的划线和想法。

> 接口资料来自开源项目 [weread2notion](https://github.com/malinkang/weread2notion) 的代码，2026-12-23 用真的 API Key 完整同步过一次（75 本），字段以真实返回为准。

## 怎么用

1. 打开 <https://weread.qq.com/r/weread-skills>，用微信读书账号登录，点「创建 Key」，再点「复制 Key」。
2. 设置 → 插件设置 → 微信读书，粘贴 API Key，点「连接」。
3. 左侧图标「微信读书」是它的 Space：没连接时说明缺什么，第一次同步完自己换成书架。设置页的「打开」和命令「微信读书：打开书架」也到同一份书架。

打开 Forsion 时同步一次（两分钟内刚同步过就跳过），之后每 6 小时一次，也可以点「立即同步」。需要桌面版 Forsion 2.14.3 以上和本机智库。

## 同步的规矩

- 书页里已有的字不改、不删，新划线加在对应章节末尾。微信读书里删掉或改过的划线、想法，这边保持原样。
- 你在书页里删掉的划线、在书架里删掉的书，不会再加回来。
- 单元格只有还是插件上次写的值时才更新。你改过的、自己加的列都不碰。
- 光标在书页里时先不写，等你离开书页再写入。
- 书架被挪走、改名或删掉时先问你，不会另建一份。
- 同一时刻最多发 4 个请求（宿主每个插件最多 8 个，超出的当场拒绝）。没发出去或对方忙时隔 2、5、15 秒各重试一次。
- 第一次同步全部取到了才建书架，中途失败不会留下半份书架；已经下好的封面图可能留在 `封面/` 里，下次直接用。

## 让 Agent 查书架

插件带一个技能 `weread-shelf`。可以直接问 Agent「我划过哪些关于孤独的句子」「把《某本书》整理成读书笔记」「最近读完了什么、哪些只读了一半」，它会自己加载技能去查。

- 只读：不改书架，不碰 API Key，不联网。整理出来的内容另存成新笔记。
- 只看得到上次同步为止、有划线或想法的书。搜索按字面匹配，不懂近义词，所以 Agent 会多换几个词去搜。
- 查询脚本用 Node 跑，桌面版 Forsion 自带。

## 数据放在哪

| 内容 | 位置 |
|---|---|
| 书架和封面 | 智库里的插件工作文件夹，缺省 `Plugins/weread/书架.db` 和 `封面/` |
| 已同步清单 | 插件数据文件夹（按智库分），不在智库里，不跟着云同步 |
| API Key | 系统的加密存储。不进智库、清单、日志 |
| 诊断记录 `diagnostics.json` | 插件数据文件夹。只有接口返回的字段名和类型、封面在哪些域名、出错的接口名和代号，没有书名和划线 |

插件访问 `i.weread.qq.com`（接口），以及放封面图的 `cdn.weread.qq.com`、`res.weread.qq.com`、`wfqqreader-1252317822.image.myqcloud.com`、`weread-1258476243.file.myqcloud.com`、`wrco-40036.sh.gfp.tencent-cloud.com`（`res.weread.qq.com` 会跳转到这里）。封面在别的域名上的书没有封面，域名会记进诊断记录；写进 `manifest.json` 的 `network` 后，下次同步会补上。

两台电脑用同一份智库时，清单各记各的：在一台上删掉、另一台还没同步过的划线，另一台会加回来。第二台电脑第一次同步会先问要不要接上现有的书架。

插件由第三方制作，不是微信读书官方出品。名称和图标属于腾讯。

## English

Syncs the WeChat Reading (WeRead) books you highlighted or commented on into a Forsion database: covers, status and progress in a gallery, and each book opens to its highlights and thoughts by chapter.

1. Open <https://weread.qq.com/r/weread-skills>, sign in, choose "创建 Key" (create), then "复制 Key" (copy).
2. Settings → Plugin settings → WeRead: paste the key and press Connect.
3. The WeRead icon on the left opens your bookshelf once the first sync is done.

It syncs when Forsion opens, then every 6 hours. What you write in a book page is never changed; later syncs only add new highlights and thoughts, and update cells you haven't edited. Highlights and books you delete are not added back. The plugin also carries a read-only skill, `weread-shelf`, so the agent can search your highlights, list what you finished and turn a book into reading notes. The key is kept in your computer's encrypted storage. Requires Forsion 2.14.3 or later on desktop with a local vault.

This is an unofficial third-party plugin. The WeRead name and icon belong to Tencent.

## 开发

```bash
node check.mjs            # 单测：假网关 + 假宿主，跑真的 main.js
node test/ui.cjs main     # 真界面台架，要先设 GENESIS_DESKTOP 指向一份构建好的 desktop
node test/ui.cjs size     # 56 本、5800 多条的量
node test/live.mjs --engine <构建好的 tangu-agent> --out <新目录>  # 真模型问三个问题，花模型额度
sh install.sh dev         # 装进 ~/.forsion-dev
```

`main.js` 里 `/* @@HOST */` 之前是纯函数，之后接宿主。
