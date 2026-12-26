# 推送检查

日常开发只运行受改动影响的测试。推送代码到 `main` 前，`pre-push` 会把待推送的版本解包到临时目录，使用默认配置构建并运行全量测试。仅修改 Markdown、删除分支和推送到其他分支时跳过。测试失败会阻止推送。

在 Linux 或 WSL 的仓库根目录安装本地钩子。已有自定义钩子时，先检查现有配置并保留原有检查。

```sh
ln -s "$PWD/src/ci/pre-push" "$(git rev-parse --git-path hooks)/pre-push"
```

GitHub Actions 在推送到 `main` 及向其发起拉取请求时运行相同的测试，也支持手动运行。Linux 环境需要 Node.js 22.19 以上、npm、g++、FFmpeg 和 OpenSSL。在干净副本中可用以下命令复现，包含 C++ 管道测试。

```sh
POT_TEST_CPP=1 npm --prefix config test
```
