# 环境清理 · DSH Go 插件

给 DSH Go 手机 App 加一个原生面板，一键扫描并清理 proot 环境里的缓存与大目录；工作区 `/root/workspace` 的垃圾交给 AI 经插件清理，`rm -rf` 只在工作区内经插件执行。

纯 Node 实现，零第三方依赖。扫描和删除都在独立 worker 线程里跑，不阻塞 DSH 主线程。

## 面板

打开方式：`插件` → `环境清理`。

- **快速扫描**：并行统计 8 个目录的文件数，每项显示文件数和扫描进度。超时的项显示 `≥`，表示至少这么多。
- **点一项选中 / 取消**：选中的项前面是 `✓`，未选是 `○`，状态栏显示已选数量。
- **删除全部**：清空所有已选项的内容，目录本身保留。

会列出的目录：

| 项 | 路径 | 说明 |
|---|---|---|
| `.cache` | `/root/.cache` | 通用缓存（pip、浏览器等），可再生 |
| `.npm` | `/root/.npm` | npm 下载缓存，可再生 |
| `build-cache-1` | `/root/.gradle/caches/build-cache-1` | Gradle 本地构建缓存，删后需重新编译 |
| `wrapper/dists` | `/root/.gradle/wrapper/dists` | Gradle wrapper 发行包，删后需重新下载 |
| `modules-2` | `/root/.gradle/caches/modules-2` | Gradle 依赖缓存，删后需重新下载 |
| `.gradle 其余` | `/root/.gradle`（排除上面三项） | 除上述三项外的其余 Gradle 文件 |
| `回收站` | `/root/.local/share/Trash` | 已删除文件暂存处 |
| `/tmp` | `/tmp` | 临时文件，可能含运行中会话的临时文件 |

## 工具 proot_clean

AI 可通过 `proot_clean` 工具扫描和清理：

| action | 作用 |
|---|---|
| `status` | 查看闸门状态、缓存允许名单 |
| `scan` | 扫描上面 8 个大目录，返回文件数与推荐清理度 |
| `delete` | 清空 `scan` 结果里选中的大目录内容（保留目录本身） |
| `workspace_scan` | 扫描工作区里的垃圾目录（`__pycache__`、`node_modules`、`build`、`dist`、`.gradle` 等） |
| `workspace_delete` | 删除 `workspace_scan` 结果里选中的工作区目录 |

`workspace_scan` / `workspace_delete` 只接受 `/root/workspace` 内的路径。

## 删除闸门

AI 调用过本插件扫描、且删除命令命中扫描结果时，shell 里的删除命令会被拦下，提示改用插件删除。未扫描过，或与扫描结果无关的删除命令不受影响。

## 安装

```sh
TMP=$(mktemp -d)
curl -fsSL https://codeload.github.com/xqe-bkflda/dshgo-proot-clean/tar.gz/refs/heads/main \
  | tar xz -C "$TMP"
mkdir -p ~/.dsh/dsh-go/plugins
cp -r "$TMP/dshgo-proot-clean-main" ~/.dsh/dsh-go/plugins/local-proot-clean
dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-proot-clean
```

装完重启引擎，打开 `插件` → `环境清理`。

## 许可

MIT
