import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

const TOOL_NAME = "vision";

// Git Bash / MSYS 的 POSIX 路径在 Windows 下会被 Node 错误解析，这里做映射：
//   /tmp/xxx      → <真实临时目录>\xxx   （Git Bash 的 /tmp 就是 os.tmpdir()）
//   /c/Users/...  → C:\Users\...
//   ~/xxx         → <用户目录>\xxx
function resolvePath(input: string): string {
  if (process.platform === "win32") {
    if (input === "/tmp") return os.tmpdir();
    if (input.startsWith("/tmp/")) return path.join(os.tmpdir(), ...input.slice(5).split("/"));
    const m = input.match(/^\/([a-zA-Z])\/(.+)$/);
    if (m) return path.join(`${m[1]}:\\`, ...m[2].split("/"));
    if (input === "~") return os.homedir();
    if (input.startsWith("~/")) return path.join(os.homedir(), ...input.slice(2).split("/"));
  }
  return path.resolve(input);
}

// ── 模型配置（全部环境变量显式配置，无默认，零厂商绑定）──
//   VISION_API_KEY     API Key（必填）
//   VISION_MODEL       模型名（必填，如 glm-4v-flash / qwen-vl-plus / llava）
//   VISION_BASE_URL    API 端点（必填，OpenAI 兼容格式）
//   VISION_MAX_TOKENS  最大输出（可选，缺省用模型自身默认）
function getConfig() {
  return {
    apiKey: process.env.VISION_API_KEY?.trim() || "",
    model: process.env.VISION_MODEL?.trim() || "",
    baseUrl: process.env.VISION_BASE_URL?.trim() || "",
    maxTokens: process.env.VISION_MAX_TOKENS?.trim() ? Number(process.env.VISION_MAX_TOKENS) : undefined,
  };
}

// 配置教程：缺任何必填配置时返回给主模型/用户的完整指引
const SETUP_GUIDE = `本工具需要显式配置多模态模型（OpenAI 兼容格式），共三个必填环境变量，无默认值：

   VISION_API_KEY    API Key（各平台控制台获取）
   VISION_MODEL      模型名
   VISION_BASE_URL   API 端点（OpenAI 兼容格式）

设置命令：
   Windows:  setx VISION_API_KEY "你的key" && setx VISION_MODEL "模型名" && setx VISION_BASE_URL "https://.../chat/completions"（重启终端/pi 生效）
   macOS/Linux: export VISION_API_KEY="你的key" export VISION_MODEL="模型名" export VISION_BASE_URL="https://.../chat/completions"（写入 ~/.bashrc 或 ~/.zshrc）

常用模型配置示例（完整三件套）：
   智谱 GLM-4V（免费）:   VISION_MODEL=glm-4v-flash  VISION_BASE_URL=https://open.bigmodel.cn/api/paas/v4/chat/completions
   通义千问 Qwen-VL:      VISION_MODEL=qwen-vl-plus  VISION_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions
   本地 Ollama:           VISION_MODEL=llava        VISION_BASE_URL=http://localhost:11434/v1/chat/completions
   OpenAI:                VISION_MODEL=gpt-4o-mini  VISION_BASE_URL=https://api.openai.com/v1/chat/completions
   豆包:                  VISION_MODEL=doubao-1.5-vision-pro  VISION_BASE_URL=https://ark.cn-beijing.volces.com/api/v3/chat/completions

可选：VISION_MAX_TOKENS 限制输出长度（缺省用模型默认）。

配置完成后重启 pi，再让我看图片即可。`;

// ── 双段式观察指令 ─────────────────────────────────────────────
// 核心思路：主模型看不了图，写不出好 prompt（等于盲人指挥）。
// 所以工具内置"全面观察"指令：无论主模型问得多泛，视觉模型都先
// 返回【第一部分：我看到的一切】（含逐字 OCR），再回答【第二部分】。
const OBSERVE_INSTRUCTION = `你是一双可靠的眼睛，请对图片做系统、全面的观察。你的回答必须包含两部分：

【第一部分：我看到的】逐项描述整张图片的全部可见内容，尽量全面、不遗漏：
- 图片类型与主体：照片/截图/文档/图表等，主要对象，人物及其动作表情
- 所有文字：逐字转录图中全部文字（标题、正文、水印、页眉页脚、图表标签、按钮、代码等）
- 布局结构：区域划分、层级关系、元素位置
- 数据与图表：表格内容、图表类型、坐标轴、具体数值与趋势
- 颜色及其它重要视觉细节

【第二部分：针对问题的回答】回答下面的问题，并引用你观察到的具体证据：`;

// ── 取图逻辑 ──────────────────────────────────────────────────────────
// 核心思路：DeepSeek 看不了图，但它知道用户发了哪张图（图片消息就在它的
// 上下文里）。所以从当前会话树回溯取图，不遍历全部消息、不收集中间数据。
//
// 算法：从 leaf（最新消息）沿 parentId 链向上走，遇到第一张图即返回。
//   默认（image_index 省略）→ 最新一张图，几乎 O(1)
//   image_index=N → 从最新往回数第 N 张（0=最新），只计数不存数据
// 空间 O(1)，只有目标那张图的 base64 会被读取。
function isImagePart(part: any): { data: string; mimeType: string } | null {
  if (part?.type === "image" && part.data)
    return { data: part.data, mimeType: part.mimeType || "image/png" };
  if (part?.type === "image_url" && part.image_url?.url?.startsWith("data:")) {
    const b64 = part.image_url.url.split("base64,")[1];
    if (b64) return { data: b64, mimeType: part.image_url.url.split(";")[0]?.split(":")[1] || "image/png" };
  }
  return null;
}

function findImageInSession(sessionManager: any, imageIndex?: number): { data: string; mimeType: string } | null {
  try {
    let cur = sessionManager?.getLeafEntry?.() ?? null;
    const visited = new Set<string>();
    let seen = -1; // 已遇到的图片计数（从最新往回）
    while (cur && !visited.has(cur.id)) {
      visited.add(cur.id);
      if (cur.type === "message" && Array.isArray(cur.message?.content)) {
        const content = cur.message.content;
        for (let j = content.length - 1; j >= 0; j--) {
          const img = isImagePart(content[j]);
          if (!img) continue;
          seen++;
          if (imageIndex === undefined || seen === imageIndex) return img;
        }
      }
      const parentId = cur.parentId;
      if (!parentId) break;
      cur = sessionManager?.getEntry?.(parentId) ?? null;
    }
  } catch {}
  return null;
}

// 兜底：仅当内存 entries 不可用时（如临时会话），才回退读文件找最近图片
function findLatestSessionImage(currentSessionFile?: string): { data: string; mimeType: string } | null {
  try {
    const sessionsDir = path.join(os.homedir(), ".pi", "agent", "sessions");
    const files: string[] = [];

    // 1. 当前会话文件优先（用户本次粘贴的图在这里）
    if (currentSessionFile && fs.existsSync(currentSessionFile)) files.push(currentSessionFile);

    // 2. 当前项目目录下的其他会话文件（按时间倒序）
    if (currentSessionFile) {
      const dir = path.dirname(currentSessionFile);
      if (fs.existsSync(dir)) {
        const others = fs.readdirSync(dir)
          .filter(f => f.endsWith(".jsonl"))
          .map(f => path.join(dir, f))
          .filter(f => f !== currentSessionFile)
          .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
        files.push(...others);
      }
    }

    // 3. 兜底：其他项目目录（按目录 mtime 倒序）
    if (fs.existsSync(sessionsDir)) {
      const projectDirs = fs.readdirSync(sessionsDir)
        .map(d => path.join(sessionsDir, d))
        .filter(d => fs.statSync(d).isDirectory())
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
      for (const dir of projectDirs) {
        if (currentSessionFile && path.dirname(currentSessionFile) === dir) continue;
        const others = fs.readdirSync(dir)
          .filter(f => f.endsWith(".jsonl"))
          .map(f => path.join(dir, f))
          .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
        files.push(...others);
      }
    }

    // 在所有候选中按消息 timestamp 取最新图片
    let best: { ts: number; data: string; mimeType: string } | null = null;
    for (const file of files) {
      const content = fs.readFileSync(file, "utf-8");
      const lines = content.trim().split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const entry = JSON.parse(lines[i]);
          const ts = entry?.timestamp ? Date.parse(entry.timestamp) : 0;
          const msg = entry.message;
          if (!msg?.content || !Array.isArray(msg.content)) continue;
          for (const part of msg.content) {
            if (part.type === "image" && part.data) {
              if (!best || ts >= best.ts)
                best = { ts, data: part.data, mimeType: part.mimeType || "image/png" };
            }
            if (part.type === "image_url" && part.image_url?.url) {
              const url = part.image_url.url;
              if (url.startsWith("data:")) {
                const b64 = url.split("base64,")[1];
                if (b64) {
                  if (!best || ts >= best.ts)
                    best = { ts, data: b64, mimeType: url.split(";")[0]?.split(":")[1] || "image/png" };
                }
              }
            }
          }
        } catch {}
      }
    }
    return best ? { data: best.data, mimeType: best.mimeType } : null;
  } catch {}
  return null;
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: TOOL_NAME,
    label: "Image Analysis",
    description: `Analyze images using Zhipu GLM-4V. Call when you need to see an image but lack vision. Defaults to the user's most recent image; use file_path/image_url to specify, or image_index to pick an earlier one.`,
    parameters: Type.Object({
      prompt: Type.String({ description: "What to ask about the image" }),
      image_url: Type.Optional(Type.String({ description: "data: URI or http(s) URL of an image" })),
      file_path: Type.Optional(Type.String({ description: "Path to an image file (e.g. a screenshot you took); accepts C:/... or /c/... paths" })),
      image_index: Type.Optional(Type.Number({ description: "Count back from the most recent image (0 = latest, 1 = previous). Omit for latest." })),
    }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      try {
        // 配置检查：缺任何必填项时弹配置教程（首次启用提示）
        const cfg = getConfig();
        const missing: string[] = [];
        if (!cfg.apiKey) missing.push("VISION_API_KEY");
        if (!cfg.model) missing.push("VISION_MODEL");
        if (!cfg.baseUrl) missing.push("VISION_BASE_URL");
        if (missing.length) {
          return { content: [{ type: "text", text: `${SETUP_GUIDE}\n\n当前缺失：${missing.join("、")}` }], details: {}, isError: true };
        }

        let imageData: string;
        let source = "";

        if (params.file_path) {
          const p = resolvePath(params.file_path);
          if (!fs.existsSync(p))
            return { content: [{ type: "text", text: `文件不存在: "${p}"（检查路径，可用 /c/... 或 C:/... 格式）` }], details: {}, isError: true };
          const ext = path.extname(p).toLowerCase().replace(".", "");
          const mimeMap: Record<string, string> = {
            png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
            gif: "image/gif", webp: "image/webp", bmp: "image/bmp",
          };
          imageData = `data:${mimeMap[ext] || "image/png"};base64,${fs.readFileSync(p).toString("base64")}`;
          source = `file:${p}`;
        } else if (params.image_url) {
          imageData = params.image_url;
          source = "url";
        } else {
          onUpdate?.({ content: [{ type: "text", text: "🔍 读取对话中的图片..." }], details: {} });
          // 1. 从会话树 leaf 向上回溯取图（默认最新一张，O(1)-ish）
          const img = findImageInSession(ctx?.sessionManager, params.image_index);
          if (!img) {
            // 2. 兜底：会话树不可用（如临时会话）时回退文件扫描
            const fallback = findLatestSessionImage(ctx?.sessionManager?.getSessionFile?.());
            if (!fallback)
              return {
                content: [{ type: "text", text: params.image_index != null
                  ? `图片索引 ${params.image_index} 无效（当前对话中没有这么多图片）。若有截图文件可传 file_path 指定，如 /c/Users/.../shot.png`
                  : "未找到图片（当前对话中没有图片消息）。若有截图文件请传 file_path，如 /c/Users/.../shot.png" }],
                details: {}, isError: true,
              };
            imageData = `data:${fallback.mimeType};base64,${fallback.data}`;
            source = "conversation:fallback";
          } else {
            imageData = `data:${img.mimeType};base64,${img.data}`;
            source = params.image_index != null ? `conversation:index:${params.image_index}` : "conversation:latest";
          }
        }

        onUpdate?.({ content: [{ type: "text", text: "🔍 GLM-4V 分析中..." }], details: {} });

        // 60s 自动超时（防 API 卡住），同时保留用户取消的 signal
        const timeoutSignal = AbortSignal.timeout(60_000);
        const ac = new AbortController();
        const onAbort = () => ac.abort();
        signal?.addEventListener("abort", onAbort, { once: true });
        timeoutSignal.addEventListener("abort", () => ac.abort(), { once: true });

        const response = await fetch(cfg.baseUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${cfg.apiKey}`,
          },
          body: JSON.stringify({
            model: cfg.model,
            messages: [{
              role: "user",
              content: [
                { type: "text", text: `${OBSERVE_INSTRUCTION}\n\n${params.prompt}` },
                { type: "image_url", image_url: { url: imageData, detail: "high" } },
              ],
            }],
            ...(cfg.maxTokens ? { max_tokens: cfg.maxTokens } : {}),
          }),
          signal: ac.signal,
        });

        if (!response.ok) {
          const err = await response.text();
          return { content: [{ type: "text", text: `API ${response.status}: ${err.slice(0, 500)}` }], details: {}, isError: true };
        }

        const data: any = await response.json();
        return {
          content: [{ type: "text", text: data.choices?.[0]?.message?.content || "无响应" }],
          details: { model: cfg.model, tokens: data.usage?.total_tokens, source },
        };
      } catch (error: any) {
        if (error.name === "AbortError") return { content: [{ type: "text", text: "已取消" }], details: {} };
        return { content: [{ type: "text", text: `错误: ${error.message}` }], details: {}, isError: true };
      }
    },
  });
}
