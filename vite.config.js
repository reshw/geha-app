import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  // VITE_DISABLE_CONSOLE 환경변수가 'true'일 때만 콘솔 제거 (main 브랜치 전용)
  const shouldDropConsole = process.env.VITE_DISABLE_CONSOLE === 'true'

  return {
    plugins: [react()],
    server: {
      host: '0.0.0.0', // 모든 네트워크 인터페이스에서 접속 가능
      port: 5173,
      // 로컬에는 서버 함수(/api)와 서버용 DB 키가 없으므로, 영수증 접수 API 만 배포 서버로 넘긴다.
      // (실제 데이터에 접수된다. 알림톡·메일 등 다른 /api 는 로컬에서 보내지 않도록 일부러 제외)
      proxy: {
        '/api/receipt': { target: process.env.RECEIPT_API_PROXY || 'https://base.scnd.kr', changeOrigin: true, secure: true },
      },
    },
    css: {
      postcss: './postcss.config.js',
    },
    esbuild: shouldDropConsole ? {
      // main 브랜치에서만 console과 debugger 제거
      drop: ['console', 'debugger'],
    } : {}
  }
})
