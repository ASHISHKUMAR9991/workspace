import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const API_PORT = Number(process.env.PORT || 4000)

// In dev, the React app runs on :5173 and forwards REST + WebSocket traffic to the Node server,
// so the browser only ever talks to one origin (no CORS setup needed).
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': `http://localhost:${API_PORT}`,
      '/collab': { target: `ws://localhost:${API_PORT}`, ws: true },
    },
  },
})
