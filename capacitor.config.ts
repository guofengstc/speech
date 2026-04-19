import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.example.speech',
  appName: '实时语音',
  webDir: 'dist',
  plugins: {
    SplashScreen: {
      launchShowDuration: 1000,
    },
    /**
     * 开启 CapacitorHttp：将所有 fetch() / XHR 请求路由到 Android 原生 HTTP Client，
     * 彻底绕过 WebView 的 CORS 限制（TTS 接口跨域请求必须启用）。
     */
    CapacitorHttp: {
      enabled: true,
    },
  },
};

export default config;
