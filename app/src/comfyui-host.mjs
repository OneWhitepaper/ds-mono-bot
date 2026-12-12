import { defineTool } from '@deepseek-ai/dsh-tools'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createComfyRuntimeClient } from './comfyui-bridge.mjs'

export async function installComfyHost(ctx, { packageDir, dataDir, sendMessage }) {
  const { mountComfyIntegration } = await import(pathToFileURL(join(packageDir, 'host', 'index.js')).href)
  ctx.plugin({
    name: 'momo-desktop-comfyui',
    inject: ['webServer', 'dsBotPlugins'],
    apply(scope) {
      const bridge = createComfyRuntimeClient({ send: sendMessage })
      scope.effect(() => {
        const dispose = mountComfyIntegration(scope, {
          dir: join(dataDir, 'comfyui', 'plugin'),
          defineTool,
          invokeRuntime: bridge.request,
        })
        return async () => {
          bridge.close()
          await dispose()
        }
      }, 'MoMo ComfyUI local integration')
    },
  })
}
