#!/bin/sh
# 安装本地 git 门禁钩子（pre-commit / pre-merge-commit）。钩子落在仓库公共
# git 目录，所有 linked worktree 共享；钩子本体只转发到各 worktree 的
# script/pre-commit.sh，规则随代码版本走。
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
COMMON=$(git rev-parse --git-common-dir)
case "$COMMON" in
    /*) ;;
    *) COMMON="$ROOT/$COMMON" ;;
esac
HOOKS="$COMMON/hooks"
mkdir -p "$HOOKS"
for name in pre-commit pre-merge-commit; do
    cat > "$HOOKS/$name" <<'HOOK'
#!/bin/sh
set -e
ROOT=$(git rev-parse --show-toplevel)
[ -f "$ROOT/script/pre-commit.sh" ] || exit 0
exec sh "$ROOT/script/pre-commit.sh"
HOOK
    chmod +x "$HOOKS/$name"
done
echo "hooks installed -> $HOOKS (pre-commit, pre-merge-commit)"
