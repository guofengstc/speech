import { useState, useEffect, useRef } from 'react';
import { Mic, MicOff, AlertCircle, Loader2, Volume2, VolumeX } from 'lucide-react';
import { CapacitorWebsocket } from '@miaz/capacitor-websocket';
import { CapacitorHttp } from '@capacitor/core';
import { ALIYUN_SPEECH_CONFIG } from './config';


// ── 常量 ────────────────────────────────────────────────────────────────

/** WebSocket 连接的唯一名称，用于插件内部标识 */
const SOCKET_NAME = 'dashscope';

/** localStorage 存储键名，用于历史记录持久化 */
const STORAGE_KEY = 'speech_sentences';

// ── 工具函数 ─────────────────────────────────────────────────────────────

/** 生成随机 UUID，用于每次识别任务的 task_id */
const generateUUID = () =>
  'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });

/** 从 localStorage 加载历史记录，应用启动时使用 */
const loadSentences = (): string[] => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
};

/** 将历史记录保存到 localStorage，数据在重启后仍然存在 */
const saveSentences = (items: string[]) => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    /* 存储空间不足时静默忽略 */
  }
};

// ── 主组件 ───────────────────────────────────────────────────────────────

function App() {
  /** 当前录音状态：idle 空闲 | connecting 连接中 | listening 录音中 */
  const [status, setStatus] = useState<'idle' | 'connecting' | 'listening'>('idle');

  /**
   * 历史句子列表，初始值从 localStorage 读取。
   * 重启录音不会清空，只会追加新内容。
   */
  const [sentences, setSentences] = useState<string[]>(loadSentences);

  /** 识别引擎实时返回的中间结果（未最终确认的文字） */
  const [interimText, setInterimText] = useState('');

  /** 错误信息，为 null 时不显示错误区 */
  const [error, setError] = useState<string | null>(null);

  /**
   * 正在播报的句子索引（-1 表示无播报）。
   * 用于在对应卡片上显示加载/播放中状态。
   */
  const [playingIndex, setPlayingIndex] = useState<number>(-1);

  /** 历史记录滚动容器的引用，用于自动滚到底部 */
  const scrollViewRef = useRef<HTMLDivElement>(null);

  // ── 音频相关引用 ────────────────────────────────────────────────────────
  const audioContextRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);

  // ── 控制逻辑引用 ────────────────────────────────────────────────────────
  /** 标记当前是否处于活跃录音状态（供音频回调内部同步判断） */
  const isActiveRef = useRef(false);
  /** 当前识别任务的 task_id */
  const currentTaskIdRef = useRef<string | null>(null);
  /** 所有已注册的 Capacitor 事件监听器句柄，停止时批量移除 */
  const listenerHandlesRef = useRef<any[]>([]);
  /** 当前正在播放的 HTML Audio 对象，用于中断上一次播放 */
  const currentAudioRef = useRef<HTMLAudioElement | null>(null);
  /** 用于中止正在进行的 TTS fetch 请求 */
  const ttsAbortControllerRef = useRef<AbortController | null>(null);

  // ── 副作用 ══════════════════════════════════════════════════════════════

  /** 每次 sentences 变化时，将最新数据写入 localStorage 持久化 */
  useEffect(() => {
    saveSentences(sentences);
  }, [sentences]);

  /** 每次有新确认句子时，将历史列表滚动到最底部 */
  useEffect(() => {
    if (scrollViewRef.current) {
      scrollViewRef.current.scrollTop = scrollViewRef.current.scrollHeight;
    }
  }, [sentences, interimText]);

  // ── 清理帮助函数 ═════════════════════════════════════════════════════════

  /** 移除上一次会话中注册的所有 Capacitor 事件监听器 */
  const removeListeners = async () => {
    for (const h of listenerHandlesRef.current) {
      try { await h.remove(); } catch { /* 忽略 */ }
    }
    listenerHandlesRef.current = [];
  };

  /** 停止并销毁所有音频相关资源（避免麦克风占用和内存泄漏） */
  const cleanupAudio = () => {
    processorRef.current?.disconnect();
    processorRef.current = null;
    sourceRef.current?.disconnect();
    sourceRef.current = null;
    audioContextRef.current?.close().catch(() => { });
    audioContextRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  };

  // ── 停止识别 ════════════════════════════════════════════════════════════

  /** 完整终止当前识别会话：发送 finish-task → 清理音频 → 移除监听器 → 断开 WS */
  const stopRecognition = async () => {
    if (!isActiveRef.current) return;
    isActiveRef.current = false;
    setStatus('idle');
    setInterimText('');

    // 通知服务端任务结束，触发最终结果返回
    if (currentTaskIdRef.current) {
      try {
        await CapacitorWebsocket.send({
          name: SOCKET_NAME,
          data: JSON.stringify({
            header: { action: 'finish-task', task_id: currentTaskIdRef.current },
          }),
        });
      } catch { /* WS 已断开则忽略 */ }
    }

    cleanupAudio();
    await removeListeners();

    // 延迟断开，保证服务端最终结果能够送达
    setTimeout(async () => {
      try { await CapacitorWebsocket.disconnect({ name: SOCKET_NAME }); } catch { /* 忽略 */ }
      currentTaskIdRef.current = null;
    }, 800);
  };

  // ── 音频采集与流式推送 ══════════════════════════════════════════════════

  /**
   * 启动音频处理管道：
   * 麦克风 → 16kHz AudioContext → ScriptProcessor →
   * Float32 转 Int16 PCM → Base64 编码 → 通过 Native WS 二进制帧发送
   */
  const startAudio = (stream: MediaStream) => {
    try {
      const Ctx = window.AudioContext ?? (window as any).webkitAudioContext;
      const ctx = new Ctx({ sampleRate: 16000 }); // 阿里云 Paraformer 要求 16kHz
      audioContextRef.current = ctx;

      const src = ctx.createMediaStreamSource(stream);
      sourceRef.current = src;

      // 4096 帧 ≈ 256ms @ 16kHz，平衡延迟与网络开销
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      processorRef.current = proc;

      proc.onaudioprocess = (ev) => {
        if (!isActiveRef.current) return; // 已停止则丢弃数据

        // 获取单声道浮点 PCM（范围 -1 ~ 1），转换为 16-bit 有符号整型
        const f32 = ev.inputBuffer.getChannelData(0);
        const i16 = new Int16Array(f32.length);
        for (let i = 0; i < f32.length; i++) {
          const s = Math.max(-1, Math.min(1, f32[i]));
          i16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }

        // 将字节数据转为 Base64（插件已 patch 支持二进制帧发送）
        const u8 = new Uint8Array(i16.buffer);
        let bin = '';
        for (let i = 0; i < u8.byteLength; i++) bin += String.fromCharCode(u8[i]);

        CapacitorWebsocket.send({
          name: SOCKET_NAME,
          data: window.btoa(bin),
          // @ts-ignore — 来自 patch-package 对插件的补丁扩展字段
          isBinary: true,
        }).catch(() => { });
      };

      // 连接音频管道
      src.connect(proc);
      proc.connect(ctx.destination);
    } catch (e) {
      console.error('音频管道初始化失败:', e);
      setError('音频初始化失败，请重试');
    }
  };

  // ── 启动识别 ════════════════════════════════════════════════════════════

  /**
   * 完整启动一次识别会话（不清空历史，只追加新内容）：
   * 申请麦克风 → 建立带鉴权 Header 的 Native WS → run-task → 推送音频流
   */
  const startRecognition = async () => {
    setError(null);
    setInterimText('');           // 清空上次残留的中间结果
    // ⚠️ 不清空 sentences，历史记录持续保留
    setStatus('connecting');

    // 第一步：申请麦克风权限
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
    } catch (err: any) {
      setError('麦克风权限被拒绝: ' + err.message);
      setStatus('idle');
      return;
    }

    const taskId = generateUUID();
    currentTaskIdRef.current = taskId;
    isActiveRef.current = true;

    try {
      // 第二步：用鉴权 Header 构建 Native WebSocket（绕过浏览器的 Header 限制）
      await CapacitorWebsocket.build({
        name: SOCKET_NAME,
        url: ALIYUN_SPEECH_CONFIG.API_URL,
        headers: { Authorization: `Bearer ${ALIYUN_SPEECH_CONFIG.API_KEY}` },
      });

      // 第三步：激活原生层的事件广播器
      await CapacitorWebsocket.applyListeners({ name: SOCKET_NAME });

      // 第四步：注册 JS 事件监听器（必须在 connect 前注册）

      // 连接建立后发送 run-task，告知服务端模型和音频参数
      const h1 = await CapacitorWebsocket.addListener(
        `${SOCKET_NAME}:connected`,
        () => {
          console.log('[WS] 已连接，发送 run-task');
          CapacitorWebsocket.send({
            name: SOCKET_NAME,
            data: JSON.stringify({
              header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
              payload: {
                task_group: 'audio',
                task: 'asr',
                function: 'recognition',
                model: ALIYUN_SPEECH_CONFIG.MODEL_ID,
                parameters: { sample_rate: 16000, format: 'pcm' },
                input: {},
              },
            }),
          });
        }
      );
      listenerHandlesRef.current.push(h1);

      // 监听服务端下行消息
      const h2 = await CapacitorWebsocket.addListener(
        `${SOCKET_NAME}:message`,
        (event: any) => {
          try {
            const msg = JSON.parse(event.data);
            const ev = msg.header?.event;

            if (ev === 'task-started') {
              // 服务端就绪，开始推送音频
              setStatus('listening');
              startAudio(stream);

            } else if (ev === 'result-generated') {
              const sentence = msg.payload?.output?.sentence;
              if (sentence?.text) {
                if (sentence.end_time != null) {
                  // 最终句子 — 追加到历史（会自动持久化）
                  setSentences((prev) => [...prev, sentence.text]);
                  setInterimText('');
                } else {
                  // 中间结果 — 只更新顶部展示，不写入历史
                  setInterimText(sentence.text);
                }
              }

            } else if (ev === 'task-finished') {
              stopRecognition();
            } else if (ev === 'task-failed') {
              setError('识别任务失败: ' + (msg.header?.status?.message ?? JSON.stringify(msg)));
              stopRecognition();
            }
          } catch (e) {
            console.error('[WS] 消息解析失败:', e);
          }
        }
      );
      listenerHandlesRef.current.push(h2);

      const h3 = await CapacitorWebsocket.addListener(
        `${SOCKET_NAME}:error`,
        (err: any) => {
          console.error('[WS] 运行时错误:', err);
          setError('WebSocket 错误: ' + JSON.stringify(err.cause ?? err));
          stopRecognition();
        }
      );
      listenerHandlesRef.current.push(h3);

      const h4 = await CapacitorWebsocket.addListener(
        `${SOCKET_NAME}:connecterror`,
        (err: any) => {
          console.error('[WS] 连接失败:', err);
          setError('连接失败，请检查网络: ' + JSON.stringify(err.exception ?? err));
          isActiveRef.current = false;
          setStatus('idle');
          cleanupAudio();
        }
      );
      listenerHandlesRef.current.push(h4);

      // 第五步：发起连接
      await CapacitorWebsocket.connect({ name: SOCKET_NAME });
    } catch (e: any) {
      console.error('[启动] 发生异常:', e);
      setError('启动失败: ' + (e.message ?? JSON.stringify(e)));
      isActiveRef.current = false;
      setStatus('idle');
      cleanupAudio();
    }
  };

  // ── 文字转语音 ══════════════════════════════════════════════════════════

  /**
   * 调用阿里云百炼 TTS 接口将指定句子转为音频并播放。
   *
   * 使用 CapacitorHttp.post() 直接经由 Android 原生 OkHttp 客户端发起请求：
   *   1. 完全绕过 WebView 的 CORS 限制（fetch() 在 WebView 中被拒绝）
   *   2. responseType: 'blob' 让 Capacitor 把二进制音频转成 Base64 字符串返回
   *   3. 将 Base64 拼成 data URI 交由 Audio 元素播放（Android WebView 完全支持）
   *
   * @param text  需要播报的文字内容
   * @param index 对应的句子索引，用于显示播放状态
   */
  const speakText = async (text: string, index: number) => {
    // 如果点击同一条正在播放的句子 → 停止播放
    if (playingIndex === index) {
      currentAudioRef.current?.pause();
      currentAudioRef.current = null;
      setPlayingIndex(-1);
      return;
    }

    // 停止上一条播放
    currentAudioRef.current?.pause();
    currentAudioRef.current = null;
    setError(null);

    // 记录本次请求目标索引，用于异步返回后检查是否已被取消
    const requestedIndex = index;
    setPlayingIndex(index);

    try {
      const resp = await CapacitorHttp.post({
        url: ALIYUN_SPEECH_CONFIG.TTS_API_URL,
        headers: {
          'Authorization': `Bearer ${ALIYUN_SPEECH_CONFIG.API_KEY}`,
          'Content-Type': 'application/json',
        },
        data: {
          model: ALIYUN_SPEECH_CONFIG.TTS_MODEL_ID,
          // compatible-mode/v1/audio/speech 遵循 OpenAI 格式，使用 "input" 字段
          // 注意：此端点仅支持 CosyVoice 系列模型（cosyvoice-v1/v2）
          // qwen3-tts 需要 WebSocket 流式 API，不适合此处的 HTTP POST 方式
          input: text,       // 要合成的文字（OpenAI 兼容格式）
          voice: ALIYUN_SPEECH_CONFIG.TTS_VOICE,  // 音色
        },
        responseType: 'blob', // Capacitor 将二进制响应体转为 Base64 字符串
      });

      if (resp.status >= 400) {
        throw new Error(`TTS 请求失败 (HTTP ${resp.status}): ${JSON.stringify(resp.data)}`);
      }

      // 如果请求期间用户已点击其他句子，则放弃播放
      if (requestedIndex !== index) return;

      // resp.data 是 Capacitor 返回的 Base64 字符串，拼成 data URI 后直接播放
      const dataUrl = `data:audio/mp3;base64,${resp.data}`;

      const audio = new Audio(dataUrl);
      currentAudioRef.current = audio;

      audio.onended = () => {
        setPlayingIndex(-1);
        currentAudioRef.current = null;
      };

      audio.onerror = (e) => {
        console.error('[TTS] 播放失败:', e);
        setPlayingIndex(-1);
        currentAudioRef.current = null;
        setError('音频播放失败，请重试');
      };

      await audio.play();
    } catch (err: any) {
      console.error('[TTS] 错误:', err);
      setError('语音播报失败: ' + err.message);
      setPlayingIndex(-1);
    }
  };


  /**
   * 删除指定索引的句子（同时同步到 localStorage）。
   * 如果该句子正在播放，先停止播放再删除。
   */
  const deleteSentence = (index: number) => {
    // 如果该条正在播放，先停止
    if (playingIndex === index) {
      currentAudioRef.current?.pause();
      currentAudioRef.current = null;
      ttsAbortControllerRef.current?.abort();
      setPlayingIndex(-1);
    } else if (playingIndex > index) {
      // 删除的条目在当前播放条之前，索引需要向前移一位
      setPlayingIndex((prev) => prev - 1);
    }
    setSentences((prev) => prev.filter((_, i) => i !== index));
  };

  // ── 按钮点击统一入口 ═════════════════════════════════════════════════════

  const toggleListen = () => {
    if (status === 'idle') {
      startRecognition();
    } else {
      stopRecognition();
    }
  };

  /** 清空所有历史记录（同时清除 localStorage） */
  const clearHistory = () => {
    if (playingIndex !== -1) {
      currentAudioRef.current?.pause();
      setPlayingIndex(-1);
    }
    setSentences([]);
    localStorage.removeItem(STORAGE_KEY);
  };

  // ── UI 状态快捷变量 ═══════════════════════════════════════════════════════

  const isIdle = status === 'idle';
  const isConnecting = status === 'connecting';
  const isListening = status === 'listening';

  const placeholderText = isConnecting
    ? '正在连接...'
    : isListening
      ? '请开始说话...'
      : '点击麦克风开始';

  // ── 渲染 ═════════════════════════════════════════════════════════════════

  return (
    <div className="flex flex-col h-screen w-full bg-[#0d0d0d] overflow-hidden">

      {/* ── 顶部：实时中间结果展示区 ── */}
      <div className="bg-[#181818] border-b border-white/5 px-5 pt-12 pb-5 flex flex-col gap-2">
        {/* 状态栏：标题 + 录音/连接指示器 */}
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-semibold tracking-[0.15em] uppercase text-gray-500">
            智能座舱实时语音助手          </span>
          {isListening && (
            <span className="flex items-center gap-1.5 text-[11px] font-medium text-red-400">
              <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse" />
              录音中
            </span>
          )}
          {isConnecting && (
            <span className="flex items-center gap-1.5 text-[11px] font-medium text-amber-400">
              <Loader2 className="w-3 h-3 animate-spin" />
              连接中
            </span>
          )}
        </div>

        {/* 错误提示 或 实时中间识别结果 */}
        {error ? (
          <div className="flex items-start gap-2 text-red-400 text-sm leading-relaxed">
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
            <span>{error}</span>
          </div>
        ) : (
          <p
            className={`text-[22px] font-semibold leading-snug tracking-tight transition-all duration-200 min-h-[1.4em] ${interimText ? 'text-white' : 'text-gray-600'
              }`}
          >
            {interimText || placeholderText}
          </p>
        )}
      </div>

      {/* ── 中部：历史记录滚动列表 ── */}
      <main ref={scrollViewRef} className="flex-1 overflow-y-auto px-4 py-4 space-y-2.5">
        {/* 历史为空时显示空状态 */}
        {sentences.length === 0 && !error && (
          <div className="h-full flex items-center justify-center">
            <p className="text-gray-700 text-sm">转写历史将在此处显示，重启录音不会清除</p>
          </div>
        )}

        {/* 历史句子列表：文字 + 播报按钮 + 删除按钮 */}
        {sentences.map((line, i) => {
          const isThisPlaying = playingIndex === i;
          return (
            <div
              key={i}
              className="flex items-start gap-2 bg-[#1c1c1c] border border-white/5 rounded-2xl px-4 py-3 group"
            >
              {/* 文字内容 */}
              <p className="flex-1 text-gray-200 text-base leading-relaxed">{line}</p>

              {/* 语音播报按钮 */}
              <button
                onClick={() => speakText(line, i)}
                title={isThisPlaying ? '停止播报' : '语音播报'}
                className={`shrink-0 mt-0.5 w-8 h-8 rounded-full flex items-center justify-center transition-all duration-200
                  ${isThisPlaying
                    ? 'bg-blue-500/20 text-blue-400 scale-110'
                    : 'bg-white/5 text-gray-500 opacity-0 group-hover:opacity-100 hover:bg-white/10 hover:text-gray-300'
                  }
                `}
              >
                {isThisPlaying ? (
                  <VolumeX className="w-4 h-4" />
                ) : (
                  <Volume2 className="w-4 h-4" />
                )}
              </button>

              {/* 单条删除按钮 */}
              <button
                onClick={() => deleteSentence(i)}
                title="删除此条"
                className="shrink-0 mt-0.5 w-8 h-8 rounded-full flex items-center justify-center transition-all duration-200
                  bg-white/5 text-gray-600 opacity-0 group-hover:opacity-100 hover:bg-red-500/15 hover:text-red-400"
              >
                <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
          );
        })}
      </main>

      {/* ── 底部：录音按钮 + 清空按钮 ── */}
      <div className="flex items-center justify-center gap-6 pb-14 pt-4 bg-gradient-to-t from-black/80 to-transparent">
        {/* 清空历史按钮（有历史时始终显示，不限录音状态） */}
        {sentences.length > 0 && (
          <button
            onClick={clearHistory}
            className="text-xs text-gray-600 hover:text-red-400 transition-colors px-3 py-1.5 rounded-full hover:bg-red-500/10"
          >
            清空记录
          </button>
        )}

        {/* 主录音按钮 */}
        <button
          onClick={toggleListen}
          disabled={isConnecting}
          className={`
            relative w-20 h-20 rounded-full flex items-center justify-center
            shadow-2xl transition-all duration-300
            ${isConnecting ? 'bg-amber-600/70 cursor-not-allowed scale-95' : ''}
            ${isListening ? 'bg-red-500 scale-110 shadow-[0_0_40px_rgba(239,68,68,0.5)]' : ''}
            ${isIdle ? 'bg-red-600 hover:bg-red-500 hover:scale-105 active:scale-95' : ''}
          `}
        >
          {/* 录音中的扩散光环 */}
          {isListening && (
            <span className="absolute inset-0 rounded-full border-2 border-red-400 animate-ping opacity-60" />
          )}
          {/* 按钮图标：录音中→停止，连接中→加载，空闲→麦克风 */}
          {isListening ? (
            <MicOff className="w-8 h-8 text-white relative z-10" />
          ) : isConnecting ? (
            <Loader2 className="w-8 h-8 text-white relative z-10 animate-spin" />
          ) : (
            <Mic className="w-8 h-8 text-white relative z-10" />
          )}
        </button>
      </div>
    </div>
  );
}

export default App;
