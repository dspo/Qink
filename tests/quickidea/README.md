# QuickIdea 测试夹具

- `fake_server.py`：QuickIdea 宿主/会话回归的假 sidecar（模拟 openidea-server，Python 3 标准库，
  无第三方依赖）。由 `quickidea_server_test` 通过 `QUICKIDEA_FAKE_SERVER` 指向运行，
  输出 JSON-RPC 2.0 / Content-Length 帧，TextEdit 线格式镜像真实 sidecar 的
  `{range, new_text}`。
- 运行：`ctest --test-dir build -R quickidea_server --output-on-failure`；需要 `python3`
  在 PATH 中（脚本带 shebang 可执行权限）。
