import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  main: {
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    },
    plugins: [externalizeDepsPlugin()]
  },
  preload: {
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    },
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    // 相对 base：打包后 loadFile(file://) 下各类资产按相对路径解析
    base: './',
    // out/renderer 在 renderer 根（src/renderer）之外，Vite 默认不清空——
    // 历次构建的 index-*.js/css 会累积并被误打进安装包，必须显式清空
    build: {
      emptyOutDir: true
    },
    // 自研 PDF 引擎按需加载 pdfjs-dist：提前预构建，否则 dev 下首次打开 PDF 时
    // Vite 才发现新依赖，会触发一次整页重载（阅读器刚打开就被刷掉）
    optimizeDeps: {
      include: ['pdfjs-dist']
    },
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src'),
        '@shared': resolve('src/shared')
      }
    },
    plugins: [vue()]
  }
})
