/**
 * 阿里云百炼实时语音识别 + 语音合成配置文件
 *
 * 优先从 Vite 环境变量（.env.local）中读取配置；
 * 如果环境变量未设置，则使用下方的兜底默认值。
 *
 * 建议在项目根目录创建 .env.local 文件来管理敏感信息：
 *   VITE_ALIYUN_API_URL=wss://...
 *   VITE_ALIYUN_API_KEY=sk-xxxx
 *   VITE_ALIYUN_ASR_MODEL_ID=paraformer-realtime-v1
 *   VITE_ALIYUN_TTS_MODEL_ID=qwen3-tts-instruct-flash
 */
export const ALIYUN_SPEECH_CONFIG = {
    /** 语音识别 WebSocket 接入地址 */
    API_URL: import.meta.env.VITE_ALIYUN_API_URL || 'wss://dashscope.aliyuncs.com/api-ws/v1/inference/',

    /**
     * 文字转语音 HTTP 接入地址。
     * 注意：DashScope Qwen3-TTS 原生接口，请求体使用 "text" 字段（非 OpenAI 的 "input"）。
     * 原生路径：https://dashscope.aliyuncs.com/api/v1/services/aigc/text2audiov2/generation
     * 兼容路径：https://dashscope.aliyuncs.com/compatible-mode/v1/audio/speech
     */
    TTS_API_URL: import.meta.env.VITE_ALIYUN_TTS_API_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1/audio/speech',

    /** DashScope API Key，生产环境请务必放在后端，勿直接写入前端代码 */
    API_KEY: import.meta.env.VITE_ALIYUN_API_KEY || '',

    /**
     * 实时语音识别模型 ID，可选值：
     *   paraformer-realtime-v1    — 标准版，16kHz，适合普通场景
     *   paraformer-realtime-8k-v1 — 电话版，8kHz，适合电话录音场景
     */
    MODEL_ID: import.meta.env.VITE_ALIYUN_MODEL_ID || 'paraformer-realtime-v1',

    /**
     * 文字转语音模型 ID。
     *
     * compatible-mode/v1/audio/speech 端点仅支持 CosyVoice 系列：
     *   cosyvoice-v1   — 第一代，支持 longxiaochun/longxiaoxia 等音色
     *   cosyvoice-v2   — 第二代，音色更多，效果更好（推荐）
     *
     * 注意：qwen3-tts 系列需要 WebSocket 流式 API，不支持此处的 HTTP POST。
     */
    TTS_MODEL_ID: import.meta.env.VITE_ALIYUN_TTS_MODEL_ID || 'cosyvoice-v2',

    /**
     * 语音合成音色。
     * CosyVoice v2 可用音色：
     *   longxiaochun   — 龙小春（女声）
     *   longxiaoxia    — 龙小夏（女声）
     *   longxiaobai    — 龙小白（女声）
     *   longyue        — 龙悦（女声）
     *   longcheng      — 龙成（男声）
     *   longhua        — 龙华（男声）
     *   loongbella     — Bella（英文女声）
     */
    TTS_VOICE: import.meta.env.VITE_ALIYUN_TTS_VOICE || 'longxiaochun',
};
