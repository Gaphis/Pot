#!/bin/sh
set -eu
CDPATH='' cd -P "$(dirname -- "$0")"

case "${1:-}" in
  -h|--help)
    printf '%s\n' '用法  ./start.sh [--port 8787]' '      ./start.sh restart [--port 8787]' \
      '      ./start.sh auth login openai-codex' '      ./start.sh auth check --provider openai-codex' \
      '      ./start.sh pi   # 在 Pi 中用 /model 选择模型'
    exit 0
    ;;
esac

# Check the existing console before a source build can replace live files.
# Restart and Pi CLI commands must still run when the console is online.
case "${1:-}" in
  auth|pi|restart) ;;
  *)
    set -- --pi --onebot-send --qq-images --qq-search "$@"
    if [ -f src/build.mjs ]; then
      status=$(unset DEEPSEEK_API_KEY OPENAI_API_KEY; node src/admin/launch.ts "$@")
      if [ -n "$status" ]; then
        printf '%s\n' "$status"
        exit 0
      fi
    fi
    ;;
esac

if [ -f src/build.mjs ]; then
  (unset DEEPSEEK_API_KEY OPENAI_API_KEY; node src/build.mjs)
fi

case "${1:-}" in
  auth|pi)
    if [ ! -x bin/node_modules/.bin/pi ]; then
      echo '此安装不含 Pi CLI，请在完整源码目录运行该命令。' >&2
      exit 1
    fi
    if [ "$1" = pi ]; then shift; fi
    exec bin/node_modules/.bin/pi "$@"
    ;;
  restart)
    shift
    unset DEEPSEEK_API_KEY OPENAI_API_KEY
    exec node bin/admin/restart.js --allow-full "$@"
    ;;
esac

exec node bin/admin/host.js "$@"
