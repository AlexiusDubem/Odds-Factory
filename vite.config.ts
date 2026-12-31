import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig({
  plugins: [
    react(), 
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['logo.png'],
      workbox: {
        cleanupOutdatedCaches: true,
        skipWaiting: true,
        clientsClaim: true,
        globPatterns: ['**/*.{js,css,html,png,svg}'],
        maximumFileSizeToCacheInBytes: 4000000,
      },
      manifest: {
        name: 'Odds Factory',
        short_name: 'Odds Factory',
        description: 'Optimize your booking codes effortlessly.',
        theme_color: '#ffffff',
        background_color: '#ffffff',
        display: 'standalone',
        icons: [
          {
            src: 'logo.png',
            sizes: '192x192',
            type: 'image/png'
          },
          {
            src: 'logo.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any maskable'
          }
        ]
      }
    })
  ],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor-firebase', test: /node_modules\/(@?firebase)/ },
            { name: 'vendor-react', test: /node_modules\/(react|react-dom|scheduler)/ },
            { name: 'vendor-icons', test: /node_modules\/(lucide-react)/ },
          ],
        },
      },
    },
  },
  server: {
    host: true,
    proxy: {
      // Proxies SportyBet API calls (for loading booking codes via the Vite dev server)
      '/api/sportybet': {
        target: 'https://www.sportybet.com',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/sportybet/, '/api/ng'),
        headers: {
          'Origin': 'https://www.sportybet.com',
          'Referer': 'https://www.sportybet.com/ng/',
        },
      },
      // Proxies booking requests to local dev server
      '/api/local': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/local/, ''),
      },
      // Proxies Gemini Match Intelligence & Rationales in local dev
      '/api/match-intelligence': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/match-intelligence/, '/match-intelligence'),
      },
      '/api/batch-rationales': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/batch-rationales/, '/batch-rationales'),
      },
      '/api/load': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/load/, '/load'),
      },
      '/api/eval-legs': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/eval-legs/, '/eval-legs'),
      },
      '/api/book': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/book/, '/book'),
      },
      '/api/today-sure-picks': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/today-sure-picks/, '/today-sure-picks'),
      },
      // Proxies fixture-level Gemini market analysis
      '/api/fixture-analysis': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/fixture-analysis/, '/fixture-analysis'),
      },
      // Proxies mobile push notification broadcast
      '/api/send-push': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/send-push/, '/send-push'),
      },
      '/api/chat': {
        target: 'http://localhost:3001',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/chat/, '/chat'),
      },
    },
  },
})
