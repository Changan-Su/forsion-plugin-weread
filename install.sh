#!/usr/bin/env bash
# 装/更新「微信读书」插件到 Forsion 家目录。
#   用法:sh install.sh [dev|prod]     缺省 dev(~/.forsion-dev);prod=~/.forsion
# 只拷插件要用的文件（测试和台架不带），拷到 <home>/plugins/weread/。
set -euo pipefail
MODE="${1:-dev}"
case "$MODE" in
  dev)  HOME_DIR="$HOME/.forsion-dev" ;;
  prod) HOME_DIR="$HOME/.forsion" ;;
  *) echo "用法:sh install.sh [dev|prod]" >&2; exit 2 ;;
esac
HERE="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME_DIR/plugins/weread"

# 不许从已安装目录内自更新:下面的 rm -rf 会先删掉复制源(自己),把插件卸成空壳
if [ "$HERE" = "$(cd "$DEST" 2>/dev/null && pwd || true)" ]; then
  echo "❌ 正在从已安装目录运行,请从源码仓的 forsion-plugin-weread/ 目录执行 install.sh" >&2
  exit 2
fi

mkdir -p "$HOME_DIR/plugins"
rm -rf "$DEST"
mkdir -p "$DEST"
for f in manifest.json main.js icon.png README.md CHANGELOG.md LICENSE; do cp "$HERE/$f" "$DEST/"; done
cp -R "$HERE/spaces" "$HERE/skills" "$DEST/"

echo "✅ 已安装 → $DEST"
echo "重启 Forsion 后：设置 → 插件设置 → 微信读书，填 API Key。"
