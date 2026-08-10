# pi-vision-tool

给 pi 主模型（DeepSeek 等纯文本模型）装上"眼睛"的视觉工具扩展：主模型调用 `vision` 工具，把图片交给任意 OpenAI 兼容格式的多模态模型识别，返回结构化文本。

> **读者对象**：本文档同时面向人类用户（安装 / 配置 / 使用）与 AI Agent（调用方式 / 返回格式 / 排错）。

## 仓库文件

| 文件 | 作用 |
|---|---|
| `vision-tool.ts` | 扩展本体（**唯一需要安装的文件**） |
| `README.md` | 本文档 |
| `ARCHITECTURE.md` | 提示词设计原理与工作机制（**可选文档**，仅供阅读，不参与安装） |
| `LICENSE` | MIT 许可证 |

## 安装（人类）

1. 把 `vision-tool.ts` 放入 pi 扩展目录：
   - **Windows**: `C:\Users\<用户名>\.pi\agent\extensions\`
   - **macOS / Linux**: `~/.pi/agent/extensions/`
2. 配置环境变量（见下节，三件套必填）。
3. **重启 pi** 生效。

> ⚠️ **安装只复制 `vision-tool.ts` 单文件**。README.md、ARCHITECTURE.md、LICENSE 等均为仓库文档，**不要**将整个仓库解压进扩展/技能目录——多余文档会被 agent 读入上下文，影响性能。

## 配置（人类 + Agent）

工具**零厂商绑定、无默认值**，通过三个必填环境变量显式指定多模态模型（OpenAI 兼容格式）：

| 环境变量 | 必填 | 说明 |
|---|---|---|
| `VISION_API_KEY` | ✅ | API Key（各平台控制台获取） |
| `VISION_MODEL` | ✅ | 模型名 |
| `VISION_BASE_URL` | ✅ | API 端点（须为 OpenAI 兼容格式，以 `/chat/completions` 结尾） |
| `VISION_MAX_TOKENS` | 可选 | 最大输出 token；缺省时用模型自身默认 |

**设置命令**：

```bash
# Windows（重启终端 / pi 生效）
setx VISION_API_KEY "你的key"
setx VISION_MODEL "glm-4v-flash"
setx VISION_BASE_URL "https://open.bigmodel.cn/api/paas/v4/chat/completions"

# macOS / Linux（写入 ~/.bashrc 或 ~/.zshrc）
export VISION_API_KEY="你的key"
export VISION_MODEL="glm-4v-flash"
export VISION_BASE_URL="https://open.bigmodel.cn/api/paas/v4/chat/completions"
```

**常用模型示例**（必填三件套的完整取值）：

| 模型 | `VISION_MODEL` | `VISION_BASE_URL` |
|---|---|---|
| 智谱 GLM-4V（flash 免费） | `glm-4v-flash` / `glm-4v-plus` | `https://open.bigmodel.cn/api/paas/v4/chat/completions` |
| 通义千问 Qwen-VL | `qwen-vl-plus` / `qwen2.5-vl-72b` | `https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions` |
| 豆包视觉 | `doubao-1.5-vision-pro` | `https://ark.cn-beijing.volces.com/api/v3/chat/completions` |
| 本地 Ollama | `llava` / `qwen2.5vl` | `http://localhost:11434/v1/chat/completions` |
| OpenAI | `gpt-4o-mini` | `https://api.openai.com/v1/chat/completions` |
| Kimi | `moonshot-v1-8k-vision-preview` | `https://api.moonshot.cn/v1/chat/completions` |

> 各平台具体模型名 / 端点以官方文档为准。

## 工具调用（Agent）

### 调用方式

工具名：`vision`。当用户发图并需要理解图片内容时调用；**默认取当前对话最新一张图片**，无需传路径。

```jsonc
// 参数 schema
{
  "prompt": "string",                       // 必填：要向图片提的问题
  "file_path": "string?",                   // 选填：本地图片路径（C:/... 或 /c/... 或 ~/...）
  "image_url": "string?",                   // 选填：data URI 或 http(s) 图片链接
  "image_index": "number?"                  // 选填：从最新往回数第 N 张图（0=最新）
}
```

**取图优先级**：`file_path` > `image_url` > 会话内自动取图。

### 返回格式

成功时返回两段式文本（工具内置固定指令保证格式）：

```
【第一部分：我看到的】   场景/主体、逐字 OCR 全部文字、布局、图表数据、颜色
【第二部分：针对问题的回答】 对 prompt 的回答，并引用观察到的证据
```

`details` 附带 `model`（实际使用的模型）、`tokens`、`source`（图片来源）。

### 配置缺失时的行为

三个必填环境变量缺任一 → 返回 `isError: true`，文本为完整配置教程（含缺失项清单、设置命令、模型示例）。**此时不要反复重试**，应先指导用户配置环境变量并重启 pi。

### 错误矩阵

| 返回文本特征 | 含义 | 处理 |
|---|---|---|
| `文件不存在` | `file_path` 无效 | 检查路径（支持 `/c/...`、`C:/...`、`~/...` 格式） |
| `未找到图片` | 会话内无图片 | 请用户发图，或改传 `file_path` / `image_url` |
| `图片索引 N 无效` | `image_index` 超出 | 改为 0 或传文件路径 |
| `API xxx: ...` | 上游 API 报错 | 检查 key/模型名/端点；429 为限流，稍后重试 |
| 配置教程文本 | 缺环境变量 | 引导用户配置后重启 pi |

## 常见问题（人类）

**配了环境变量但还报缺配置** → 重启 pi（环境变量在启动时读取）。

**输出被截断** → 设置 `VISION_MAX_TOKENS` 调大（glm-4v-flash 上限 1024，其他模型通常更高）。

**换模型** → 改 `VISION_MODEL` / `VISION_BASE_URL` 后重启 pi，无需改代码。

## 许可证

[MIT License](./LICENSE) © 2025 buhuikongpan
