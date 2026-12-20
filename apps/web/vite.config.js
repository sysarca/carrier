import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import babel from '@rolldown/plugin-babel'
import { defineConfig, loadEnv } from 'vite'
import process from 'node:process'
import config from './config.json' with { type: 'json' }
import pkg from './package.json' with { type: 'json' }

// Where /api is forwarded during `npm run dev` / `vite preview`.
// Defaults to a backend running on this machine (config.json); point it
// elsewhere with CARRIER_BACKEND=http://<host>:<port>, on the command line
// or in a gitignored .env.local.
const env = { ...loadEnv('', process.cwd(), 'CARRIER_'), ...process.env }
const backendTarget = env.CARRIER_BACKEND || `http://${config.hostIp}:${config.backendPort}`

const apiProxy = {
  '/api': {
    target: backendTarget,
    rewrite: (path) => path.replace(/^\/api/, ''),
    ws: true, // live SSH sessions at /api/shell
  },
}

// https://vite.dev/config/
export default defineConfig({
  // The version shown in the navbar (from package.json) and when it was built.
  define: {
    'import.meta.env.VITE_CARRIER_VERSION': JSON.stringify(pkg.version),
    'import.meta.env.VITE_CARRIER_BUILT': JSON.stringify(new Date().toISOString()),
  },
  plugins: [
    react(),
    babel({ presets: [reactCompilerPreset()] })
  ],
  server : {
    port: 4455,
    host: true,
    strictPort: true,
    proxy: apiProxy,
  },
  preview: {
    proxy: apiProxy,
  },
})
