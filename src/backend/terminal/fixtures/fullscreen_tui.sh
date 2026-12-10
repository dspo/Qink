#!/bin/sh
# 全屏 TUI 夹具（render_test 像素组回放，纯 POSIX sh，不依赖 bash）。
#
# 模拟 Claude Code 一类全屏 TUI 的行为契约：进备用屏、藏光标、**按真实
# winsize** 画满幅画面、收 SIGWINCH 就整屏重画。画面用背景色铺格（不依赖
# 字形覆盖），测试按格子采样像素：
#   row 0 / row rows-1          蓝底满行（顶/底边框）
#   col 0 / col cols-1          绿底（左右边框，行 1…rows-2）
#   rows 2…4 × cols 2…11        橙底 3×10 色块（logo 位）
#   row 1 (col 13 起)           文本 "fixture <rows>x<cols>"（子进程眼里的尺寸）
#   rows rows-6…rows-4          品红输入框（上下沿实心满行 + 提示行竖边），
#                               框内默认底色
#   row rows-3                  状态行：左 status: ready、右 hint（贴到 col cols-3）
# 任何一处错位（winsize 不对、vt 网格 ≠ 可视网格、DPR 重复折算）都会让采样
# 格的颜色对不上——尤其右下角 (rows-1, cols-1)。
stty -echo 2>/dev/null
printf '\033[?1049h\033[?25l\033[2J'
trap 'redraw=1' WINCH
redraw=1
while :; do
    if [ "$redraw" = 1 ]; then
        redraw=0
        set -- $(stty size 2>/dev/null)
        rows=${1:-0}
        cols=${2:-0}
        if [ "$rows" -gt 12 ] && [ "$cols" -gt 24 ]; then
            printf '\033[2J'
            # 顶/底边框：蓝底满行（行号 1 基）
            printf '\033[1;1H\033[48;5;21m%'"${cols}"'s\033[0m' ''
            printf '\033[%s;1H\033[48;5;21m%'"${cols}"'s\033[0m' "$((rows))" ''
            # 左右边框：绿底（行 2 … rows-1）
            r=2
            while [ "$r" -lt "$rows" ]; do
                printf '\033[%s;1H\033[48;5;46m \033[%s;%sH\033[48;5;46m \033[0m' \
                    "$r" "$r" "$cols"
                r=$((r + 1))
            done
            # logo：橙底 3×10（rows 2…4 × cols 2…11，0 基）
            printf '\033[3;3H\033[48;5;208m%10s%0s' '' ''
            printf '\033[4;3H\033[48;5;208m%10s%0s' '' ''
            printf '\033[5;3H\033[48;5;208m%10s%0s' '' ''
            # 尺寸水印：子进程读到的 winsize（row 1，col 13 起，0 基）
            printf '\033[2;14H\033[0mfixture %sx%s' "$rows" "$cols"
            # 输入框：品红实心上下沿（cols 2…cols-2，0 基）+ 提示行 rows-5
            # 的左右竖边与 "> type here"。描边行不用 "+"/"-" 拼边框——夹具
            # 契约是「背景色铺格、不依赖字形覆盖」，采样格必须是纯背景格
            #（"+" 的笔画交叉点恰在格心，采样会读到前景墨水）
            box=$((cols - 3))
            printf '\033[%s;3H\033[48;5;201m%'"${box}"'s\033[0m' "$((rows - 5))" ''
            printf '\033[%s;3H\033[48;5;201m|\033[0m > type here' "$((rows - 4))"
            printf '\033[%s;%sH\033[48;5;201m|' "$((rows - 4))" "$((cols - 1))"
            printf '\033[%s;3H\033[48;5;201m%'"${box}"'s\033[0m' "$((rows - 3))" ''
            # 状态行 row rows-3：左「status: ready」，右对齐到 col cols-3 的提示
            printf '\033[%s;4H\033[0mstatus: ready' "$((rows - 2))"
            printf '\033[%s;%sHhint' "$((rows - 2))" "$((cols - 3))"
        fi
    fi
    sleep 3600 &
    wait $!
done
